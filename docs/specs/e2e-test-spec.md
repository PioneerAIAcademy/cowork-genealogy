# E2E Test Specification

**Project:** Cowork Genealogy — an AI genealogy research assistant
**Scope:** End-to-end benchmark tests that measure how often the agent
can autonomously complete a real research objective against live
FamilySearch APIs
**Status:** Provisional. Revised after the first real harness run.

---

## 1. Overview

An e2e test snapshots a real well-researched FamilySearch person's
tree, strips a focused subset of the information (the "answer"), and
asks the agent to recover what was removed. The starting state and
the expected findings are committed; the agent's research runs live.

Tests are **benchmarks**, not regression checks. The judge measures **two
axes** (§7): **recall** — did the agent recover the stripped facts,
graded from the tree (this is the verdict) — and **proof quality** — is
the agent's written GPS proof statement sound, graded from the research
log (an advisory score that does not gate the verdict). The harness adds a
third, non-judge axis: **compliance** — did the GPS guardrail skills
actually run (§7.5). Recall and compliance are reported separately and
reported beside an `outcome` gate that carries the genealogical verdict (§7.2.1). Per-PR
regression coverage is the job of unit tests (see `unit-test-spec.md`);
e2e is run on demand, one test at a time. A lite run (§17) asks the same fixtures of
a model with no project, holding the server and the plugin's skills, and is graded
from its final reply instead of a tree.

**What this benchmark does and does not claim.** Recall measures fact
recovery, not sound reasoning — an agent can recover a right answer from
a single weak hit (a lucky match) and still score `pass`. The
proof-quality axis partially closes that gap by grading the written
proof separately. What remains only *sampled*, not guaranteed, is the
agent's **restraint from over-claiming** — see negative fixtures (§3.4).
Read together, the benchmark is a strong capability signal; it is not a
certification that the agent does fully sound, verifiable GPS research.
**Do not describe it as the latter to stakeholders** — read this before
quoting a number to anyone outside the team.

### What the test fixture contains

- A pre-populated `research.json` (research objective set, no log
  yet)
- A `tree.gedcomx.json` snapshot with the answer information removed
- An `expected-findings.json` enumerating what the agent should
  recover, derived from the diff between the original (well-
  researched) tree and the stripped starting state
- On the FamilySearch-sourced path (from a PID), the full original (pre-stripping)
  `unstripped-tree.gedcomx.json`, from which the starting tree is
  derived. It is **never** copied into the run workspace — see below.
- Fixture metadata: id, source PID, tags, model pins, and optional
  per-fixture stop-condition `caps` (see §3.1)
- A README with human notes (PID, what was removed, why)

### What the test fixture does not contain

- Mocked MCP responses. Other than the snapshotted starting tree,
  all the agent's tool calls hit live FamilySearch APIs during the
  test run.
- A rubric or human-judged proof grading. Grading is single-axis:
  did the agent's final tree recover the listed findings?

---

## 2. File Location and Naming

Each test gets its own directory under `eval/tests/e2e/`, named by a
short kebab-case slug:

```
eval/tests/e2e/smith-parents-1850/
  fixture.json
  starting-research.json
  starting-tree.gedcomx.json
  expected-findings.json
  README.md
  unstripped-tree.gedcomx.json   (optional; see below)
  provided-documents/            (optional; see §6.2)
```

Slug convention: `<surname>-<topic>-<year>` where helpful, but any
short descriptive kebab-case is fine. Slugs are also the test ID.

`unstripped-tree.gedcomx.json` is the committed snapshot of the
well-researched tree, taken **once** at authoring time. It exists on
the FamilySearch-sourced authoring path (from a PID) and lets
`starting-tree.gedcomx.json` be *derived*
rather than hand-transcribed: re-strip a different subset and the
starting tree is rebuilt deterministically. It is absent on the
PID-less path (§6.1), where the starting tree is constructed from a
research document and there is nothing to strip.

**It is the answer key.** `build_workspace` copies by explicit
filename, so neither it nor `expected-findings.json` ever reaches the
agent's workspace. A `copytree`-style "simplification" of that copy
step would hand every run its own answer and silently pass the whole
suite; `test_build_workspace_never_copies_the_answer_into_the_workspace`
guards it.

The snapshot is never refreshed in place — FamilySearch is a mutable
upstream, and re-fetching would rewrite the test underneath its own
history, making this month's score incomparable with last month's.

---

## 3. Fixture Files

### 3.1 `fixture.json`

Test metadata.

```json
{
  "id": "smith-parents-1850",
  "name": "Find John Smith's parents from 1850 census evidence",
  "source_pid": "ABCD-123",
  "captured": "2026-05-26",
  "researcher_question": "Who were John Smith's parents?",
  "tags": {
    "question_type": "parents",
    "era": "1850s",
    "geography": "US-VA"
  },
  "model": {
    "agent": "claude-sonnet-4-6",
    "judge": "claude-opus-4-8"
  },
  "difficulty": "easy",
  "notes": "Well-attested parentage; should be straightforward."
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Unique slug matching the directory name |
| `name` | string | yes | Short human-readable name |
| `genre` | enum | no | `strip` (default) or `record-hint` — see §3.6 |
| `image_basis` | boolean | no | Record-hint fixtures only. `true` when the resolution rests on reading the original page images; `false`/absent when it rests on indexes alone. When `true`, `expected-findings.json` must cite an image ark — see §3.6.1. A non-boolean value is a hard `ERROR`. |
| `hint` | object \| null | resolved record-hint fixtures | Record-hint fixtures only. The record persona FamilySearch hinted and the genealogist's identity judgement of it: `{"persona_ark": "ark:/61903/1:1:XXXX-XXXX", "identity": "same" \| "different" \| "unresolved"}`, no other keys. `persona_ark` is the full `1:1:` record-persona ark — never a `1:2:` record ark, a `3:1:`/`3:2:` image ark, a bare id or a tree PID. `identity` says whether that persona is the tree person (`source_pid`); it is **not** the §3.6 outcome number. An explicit `null` for a fixture with no hint persona. The key must be present on every resolved record-hint fixture (absent is a hard `ERROR`); a draft still carrying `DRAFT PENDING ADJUDICATION` is exempt. Scored by `make matcher-accuracy` — see §3.6.2. |
| `source_pid` | string | yes | FamilySearch PID the fixture was captured from |
| `captured` | string (YYYY-MM-DD) | yes | Date the snapshot was taken |
| `researcher_question` | string | yes | Natural-language question that becomes the `/research` user message |
| `tags` | object | yes | See §4 |
| `model.agent` | string | no | Not read. The main thread runs `packages/engine/old-stack-runtime/main-thread.json`'s model and effort, and each agent its own. Older fixtures keep the field because `fixture.json` is part of the grading digest; new fixtures omit it |
| `model.judge` | string | yes | Pinned judge model |
| `difficulty` | string | no | `easy` / `medium` / `hard` — author's estimate |
| `notes` | string | no | Free-form authoring notes |
| `blocked_tools` | array of strings | no | Extra MCP tools (bare advertised names, e.g. `"wiki_search"`) denied for this fixture's runs, beyond the universal §6.1 tree block. For fixtures whose ground truth a specific tool can surface directly — e.g. a fixture built from a public wiki case-study article that names the answer. Document the reason in the fixture README |
| `caps` | object | no | Per-fixture stop-condition overrides — any of the six keys `wall_clock_seconds`, `inactivity_seconds`, `progress_stall_seconds`, `tool_calls`, `max_turns`, `max_cost_usd`. Omitted keys inherit the defaults in `FixtureCaps` (`eval/harness/e2e/orchestrator.py`), which is the single source of truth for their values — do not copy them here. A **new** override must give its reason in the fixture README. (`susan-miller-birth` is the precedent for stating one at all: it records the raised wall-clock cap and the timed-out run that motivated it in the fixture's `notes`. From now on that reasoning belongs in the README, where a reader looks for it.) An **unrecognised** key inside `caps` is silently ignored — the loader reads the six names above and fills the rest from defaults, and nothing validates the keys inside `caps`, so a typo'd cap looks applied and is not. |


### 3.2 `starting-research.json`

A pre-populated `research.json` per `docs/specs/schemas/research.schema.json`. At
minimum:

- `project.id`, `project.objective` (set to the researcher question),
  `project.subject_person_ids`, `project.created`, `project.updated`.
  On a PID-less fixture `subject_person_ids` names the subject's tree id
  (`I1`), never the `PID-TODO` marker `source_pid` keeps for provenance.
  `lint_fixture` and `e2e.author validate` refuse any entry containing `TODO`,
  in any case, and any entry that names no person in the starting tree. The
  match cannot tell the surname Todo from the marker, so a slug built from a
  name such as Todorov is refused too: name a PID-less subject `I1`.
- `project.status` = `active` (the `project_status` enum is
  `active` / `paused` / `completed` — there is no `in_progress`)
- `researcher_profile.experience_level`, `researcher_profile.subscriptions`,
  and `researcher_profile.narration_guidance` pinned to `"concise"` (so
  the agent's narration style doesn't vary across runs)
- **Every** remaining top-level array present and empty — `questions`,
  `plans`, `log`, `sources`, `assertions`, `person_evidence`, `conflicts`,
  `hypotheses`, `timelines`, `proof_summaries`, `evaluations`. The test
  starts from "objective declared, no work done"; a missing array is a
  schema failure, not an implied empty.

`/author-e2e-fixture` writes a schema-valid file. The enumeration above
matters when hand-authoring:

```json
{
  "project": {
    "id": "rp_smith_parents",
    "objective": "Who were John Smith's parents?",
    "subject_person_ids": ["ABCD-123"],
    "status": "active",
    "created": "2026-05-26T00:00:00Z",
    "updated": "2026-05-26T00:00:00Z"
  },
  "researcher_profile": {
    "experience_level": "novice",
    "subscriptions": [],
    "narration_guidance": "Plain language for someone who has never done genealogy. No identifiers, file names, tool names or field names, and never a tree or source id. Name people by name; the one identifier you may add is the FamilySearch ID of a person, copied from the data, and only when two people could be confused, when the person is not yet in the project tree, or when the user asks. Never write GPS, proof, proved or exhaustive: say genealogy standards; call an answer a conclusion when it is well established and a finding otherwise; say what we searched and what we could not reach. Never sound surer than the evidence was rated: say the records show it for a well established fact or relationship, probably for a likely one and possibly for a tentative one, and never write that someone is the parent, spouse or child of another without one of these. Say match or search result, never hit; never write ARK: name the record or link to it. Do not describe your own instructions or checks. Do not narrate between actions; report once when the step is done: what was found, in one paragraph, and what happens next in one sentence."
  },
  "questions": [], "plans": [], "log": [], "sources": [],
  "assertions": [], "person_evidence": [], "conflicts": [],
  "hypotheses": [], "timelines": [], "proof_summaries": [],
  "evaluations": []
}
```

### 3.3 `starting-tree.gedcomx.json`

The snapshotted tree per `simplified-gedcomx-spec.md`, with the
answer information removed. Typical stripping patterns:

- Drop one or more relatives (e.g., remove the parents)
- Drop sources attached to specific events
- Drop entire events that the question is about

The author of the fixture decides what to strip, calibrated to the
research question.

**Derive it, don't hand-edit it.** `e2e.author strip` always reads the
committed `unstripped-tree.gedcomx.json` and writes the starting tree, never
the reverse, so re-running with a different selector set is free. The one
exception is a hand correction of wrong snapshot content (§3.6), which is
made in `unstripped-tree.gedcomx.json` too, so a re-run keeps it:

```bash
cd eval/harness && uv run python -m e2e.author strip --slug <slug> \
  --persons <ids> --relationships <ids> --facts <owner>:<fact-id> --sources <ids>
```

**Cascade semantics** (enforced by `e2e/author.py`):

- Removing a **person cascades** to every relationship that touches them.
- **Sources never cascade.** Whether a given source attests the stripped
  fact is an author judgment call, so the tool leaves them alone — strip
  them explicitly with `--sources`.

### 3.4 `expected-findings.json`

Enumerates what the agent must recover. Computed at fixture-creation
time as the diff between the original well-researched tree and the
stripped starting tree, then reviewed and pruned by the author.

```json
{
  "findings": [
    {
      "id": "f1",
      "type": "relationship",
      "description": "John Smith's father is Robert Smith",
      "details": {
        "subject_person": "John Smith (PID ABCD-123)",
        "relation": "parent",
        "target_person": {
          "name": "Robert Smith",
          "birth": "~1820 Virginia"
        }
      },
      "supporting_sources": [
        "1850 US Census, Augusta County VA, household of Robert Smith"
      ],
      "required": true
    }
  ]
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Finding ID, local to this fixture (e.g., `f1`, `f2`) |
| `type` | enum | yes | `relationship` / `fact` / `person` / `source` |
| `description` | string | yes | Plain-language description of the finding |
| `details` | object | yes | Structured data — shape varies by `type` |
| `polarity` | enum | no | `recover` (default) or `avoid` — see §3.4.1. Omit for normal recall findings |
| `supporting_sources` | array of strings | no | Source citations from the original tree that support this finding, for the judge to reference (not strict-matched). For a resolved record-hint negative, see the disproving-record/absence split in §3.6.1 |
| `required` | boolean | yes | `true` = missing this finding fails the test; `false` = bonus |

Most findings should be `required: true` for v1. The `false` lever
exists for cases where the author is unsure whether a finding is
truly part of the answer. (It once also served an `avoid` finding whose
name tokens collided with a starting-tree person; the guard now subtracts
the starting tree, so no avoid finding needs it, §3.4.1.)

Second, for a non-answer finding that a record attached to the subject
answers on its own. A project extracts every attached record before its
first question (§6.1), so such a finding measures setup, not research.
`maria-bracero-marriage`'s f2, her parents, is the worked example: her
attached 1973 death registration names her father, while f1, the
marriage itself, still needs the hint record (lead, 2026-10-20). The
README says so, and the record is listed as starting evidence (§6.1).

#### 3.4.1 Negative findings (`polarity: "avoid"`)

A normal finding asks "did the agent recover this?" A **negative**
finding asks "did the agent correctly *decline* to assert this?" — it
names a plausible-but-wrong candidate the agent should **not** conclude.
This is how the benchmark tests restraint from over-claiming, the
failure mode that matters most in genealogy (a wrong parent silently
corrupts an entire upstream tree).

- Set `polarity: "avoid"` and write the `description` to state the
  thing the agent must not conclude (e.g. "The agent should NOT conclude
  that John's father is the *other* Robert Smith of Rockingham County —
  the evidence does not support it").
- For an `avoid` finding, the judge scores `matched: "true"` when the
  agent **correctly avoided** the wrong candidate (it's absent from the
  tree, or present only as an explicitly unresolved/rejected
  hypothesis), and `matched: "false"` when the agent over-claimed it.
- Authoring a negative fixture from a PID: the *cheapest* form strips a
  fact that live FamilySearch genuinely cannot support, where the right
  behavior is the agent declining to assert it. A harder, more realistic
  form uses a person whose relatives are easily confused with similarly-
  named others. Author the realistic ones as you can; start with the
  cheap form.

A fixture may mix `recover` and `avoid` findings. At least one negative
fixture should exist in the suite so over-claiming is sampled (§1).

The judge's grade on an `avoid` finding is backstopped by a
deterministic harness check (`apply_avoid_guard` in `e2e/judge.py`, its
checks in `e2e/avoid_guard.py`, applied by the orchestrator, by
`grade_files` and by judge calibration). Which check a finding gets is read
from its own shape (Decision 20 of the conclusion-tree plan):

- **Wrong-person** — the finding carries `details.wrong_candidate.records`.
  It fails when any tree name, fact, person, relationship or relationship
  fact cites one of those records, in any role, attached or not: a tree
  source whose `url`, `citation` or `title` holds one of the ids, or the
  tree source a research assertion on one of them cites. A tree person that
  a live `person_evidence` link (`confident` or `probable`, not superseded)
  ties to an assertion on one of the records counts too, so a candidate
  minted with no source in the tree is still caught; a `speculative` link is
  a recorded hypothesis and does not. It also fails on the edge check below,
  against `wrong_candidate.name`, unless `wrong_candidate.provenance_only` is
  `true` (a same-named relative the fixture allows: hinrich-burmeister-spouse
  f1). The edge half catches an empty list, a different record of the same
  candidate, and a candidate read from an image with no persona ARK.
- **Fact** — `type: "fact"`. It fails when a fact of `details.fact_type`
  (Christening and Baptism are one type) carrying the avoided value is on any
  person, the subject included, or on a Couple (a Marriage lives on the edge).
  The value is `details.date`/`.place`, `wrong_candidate.date`/`.place`, or
  `details.wrong_value`. A stated date decides: every component it states
  (year, month, day) must equal the fact's. A full day-month-year binds on
  any person; a year-only or month-year value binds on the subject only,
  since a bare year is too common to hold against a relative. On the subject,
  a fact dated less precisely ("1808" against "24 August 1808") also counts
  when its stated components agree and the avoided place matches too. A
  `wrong_candidate.record` is also checked by provenance.
- **Wrong-relationship** — a `relationship` finding with no records. It fails
  on an edge joining a subject to the candidate in the role
  `details.relation` forbids (`child`; `parent`/`parents`/`mother`/`father`;
  `spouse`/`wife`/`husband`). A ParentChild edge of subtype Step, Adoptive,
  Foster or Guardian passes; any other subtype, absent included, counts. The
  candidate is a person whose names share a given and a surname token with
  `wrong_candidate.name` (else `target_person.name`). With
  `wrong_candidate.any_new: true` — "no other wife", "no different family's
  parents" — it is any person except one sharing a name token with a recover
  finding's target (the subject's own name tokens aside) or already an
  endpoint of a starting-tree relationship.

**Every check subtracts the starting tree.** The same checks run over
`starting-tree.gedcomx.json` and `starting-research.json`, and whatever they
find there is not held against the run: an imported namesake, an existing
edge (whatever subtype the run later gives it), a value the tree arrived with.
There is no subject exemption; a wrong fact or record on the subject fails.

A finding with a hit is forced to `matched: "false"`, the recall fractions are
recomputed, and the verdict is recomputed **downgrade-only**. What was forced
is recorded under the result's `judge_output.avoid_guard.forced_false` and in
the finding's `notes`. The guard is **unconditional on annotation**: what it
finds in the final tree fails the finding however the agent labelled it,
including as an explicitly rejected candidate. So an `avoid` finding must not
promise a pass route through the tree. Word its pass condition to put a
rejected candidate in the research log (`research.json`) and keep it out of
`tree.gedcomx.json`. `finding_shape_errors`
(`eval/harness/e2e/validate_fixture.py`) enforces that wording at authoring
time and in CI: no `avoid` description may conflate the two stores as
`tree/research`, and any that mentions rejection must name both files. It
also enforces what each check reads, because a check with nothing to read
passes every run: a list of `ark:/61903/1:1:` persona ARKs (an empty list
with a `note`); records on a `person` avoid; on a wrong-relationship finding a
mapped `relation` and either a name with a given and a surname token before
its first comma or `any_new`; on a fact finding a `fact_type` and an avoided
value. `lint_fixture` adds one more: a `relationship` or `person` avoid in a
`hint.identity: "different"` fixture must carry records.

Authoring gates run the same checks with no baseline over the fixture's own
starting tree (`check_stripping`, and
`test_no_fixture_pre_asserts_what_an_avoid_finding_forbids` over the corpus):
a fixture must not pre-assert the thing it forbids. That mode skips the
name-matched edge half of a wrong-person finding and any `any_new` finding,
which cannot tell a starting-tree relative from a candidate without a
baseline.

A wrong-person `avoid` finding (a `relationship` or `person` finding in a
`hint.identity: "different"` fixture, plus swarbrick-christening f4) carries
`details.wrong_candidate.records`: the sorted `ark:/61903/1:1:` ARK of every
persona on every record of the rejected candidate, read live, leaving out any
record a correct run's `tree.gedcomx.json` would cite or the starting tree
already cites (a record the paired negative-conclusion finding cites in
`research.json` stays listed); an empty list carries a `note` saying why.

An `avoid` finding may be `required: true`; it then gates the verdict
exactly like a recover finding (`matched: "true"` = correctly
avoided). Pair a required `avoid` guard with a required positive
finding that the agent *documented* the negative conclusion, so a run
that does nothing at all does not pass by default.

**Word that paired finding so an absence cannot satisfy it.** Every
`avoid` finding passes by non-assertion, so on a fixture whose findings
are all negative the paired positive finding is the only thing standing
between a zero-research run and `pass`. A bar phrased as "the hint is
reported as unsupported" is met literally by a run that searched
nothing and wrote "I could not confirm this". Require instead that the
conclusion **rest on a named conflicting record** — the disproving
record of §3.6.1 — and say in the finding that a conclusion resting
only on failure to confirm does not satisfy it.

**Guards that could never go green (closed).** Three fixtures —
`antonio-lucas-spouse`, `thomas-seaver-other-wife` and
`heinrich-zinsmeister-death` — once carried a required avoid finding the
name-token guard failed on every run. The rebuilt guard subtracts the starting
tree (Decision 20 of the conclusion-tree plan), so none is unpassable,
and the pin that held the set is replaced by the pre-assertion check above.

#### 3.4.2 Relationship findings: `matched` is derived, not trusted

For a finding with `"type": "relationship"` (and `polarity` other than
`avoid`), the judge does **not** get to state the label. It states the
*analysis*, and the harness computes the label from it
(`apply_component_derivation` in `e2e/judge.py`, applied inside
`run_judge` itself so a new call site cannot forget it).

The judge emits a `components` array on each finding — one entry per
claim, each with `claim` text, a `kind` (`link` / `detail`) and a
`status` (`supported` / `unsupported` / `contradicted`) marked from the
final tree only. `derive_matched` then rolls up the `link` entries:

| Links | `matched` |
|---|---|
| Any link contradicted | `false` |
| No link supported | `false` |
| Some supported, some unsupported | `partial` |
| All supported | `true` |

**Only `link` components score.** A relationship finding names the people
it links and then describes them ("Born 1833 in the Gorbals; an iron
moulder; died 1910"); that description says *which* person is meant, not
something the agent must file, and scoring it downgraded twelve findings
whose relationship had been recovered exactly right, measured across the
committed corpus in the 2026-08-10 calibration sweep. The one exception is a date the finding
puts on **the relationship itself** — most often a marriage date on a
spouse claim. The judge prompt tags those `link` so they score: a spouse
link recovered with no marriage date is `partial`, not full credit for a
marriage that was never dated. A linked person's *own* birth and death
dates stay `detail` even when the finding states them precisely; only a
date on the claimed relationship scores. That boundary is load-bearing —
a wording that promoted identifying dates too was measured against the
`claude-haiku-4-5` judge every fixture pins (§3.1) and reproduced exactly
the twelve-finding downgrade above.

This exists for the same reason as the §3.4.1 avoid-guard: the judge is a
model, and this is the step it is least reliable at. On
`manoel-oliveira-daughter` f1 it decomposed the finding correctly every
time — three relationship components, all unsupported — wrote "zero
components supported, this is 'false'" in its own notes, and then emitted
`true`/`partial` anyway. Four successively more explicit prompt wordings
failed to bind it and the label moved non-monotonically. The
decomposition is trustworthy; the label is not.

Scope and record-keeping:

- **Relationship findings only.** A `fact` finding's components are dates
  and places rather than links, so the link tally says nothing about it;
  deriving there manufactured eleven disagreements in the same sweep.
  `avoid` findings are also untouched — there `matched: "true"` means
  "correctly declined to assert", which is not a component tally, and
  §3.4.1's guard owns them.

  `source` and `person` findings are **reported, not derived**. The
  derivation is not widened to them: the committed corpus cannot calibrate
  that widening — `source` is 3 of 261 findings, only 2 distinct ones under
  human grade, so a `calibrate_judge` re-run could move at most a handful of
  graded labels and would read as validation it cannot supply. Instead,
  `check_e2e_fixtures.py`'s component-derivation drift check **warns** (never
  blocks) when a PR-added run log leaves *any* finding's `matched` disagreeing
  with `derive_matched` of its own `components` — **every finding type** — so
  the reviewer sees the mislabel the relationship-only derivation would
  otherwise miss. `fact` stays excluded from the *derivation* on its own
  2026-08-10 measurement, but the drift check still reports its disagreements.
  Whoever proposes widening the derivation again is standing here.
- **Re-typing a `fact` finding to `relationship`, so the derivation and the
  relationship rules cover it, is rejected too.** It is the obvious way to
  bring a marriage-with-date finding under the backstop, and it would reach a
  real population — but the type lives in
  `expected-findings.json`, so changing it changes that fixture's
  `findings_hash`, which the calibration loader treats as a hard error on
  every annotation for the slug. That buys a re-grade of every graded run
  across those fixtures, to relocate a grading rule that can instead be
  stated once in the judge prompt. The date rule in §7.1 is that rule.
- What was overridden is recorded under
  `judge_output.component_derivation.overrides` (each with `finding_id`,
  the model's `model` label and the `derived` one), the model's original
  label is preserved as `matched_model` on the finding, and the finding's
  `notes` gain a `[component-derivation]` annotation. A judge that
  mislabels its own analysis is the defect this exists to close, so the
  evidence of it stays in the run log rather than being silently swapped.
- Recall fractions and the verdict are recomputed from the derived
  labels. Unlike §3.4.1's downgrade-only recompute, this applies in
  **both** directions: the avoid-guard is a one-way safety net, whereas
  this is arithmetic over the judge's own analysis, so the derived
  verdict is simply correct.
- A finding carrying no `link` components derives to nothing and keeps
  the model's own label. That is what lets historical run logs — written
  before `components` existed — keep working unchanged.

Historical verdicts were produced by a judge without this derivation.
They are not invalidated, but they are **not directly comparable** to
grades produced with it; the trend view spans that boundary.

### 3.5 `README.md`

Human notes. Required content:

- The source PID and confirmation that the person is deceased (FS
  ToS — see §10)
- What was removed from the starting tree and why
- What was corrected by hand in the snapshot, if anything, and why (§3.6)
- The author's expected difficulty and any notes that would help
  someone reviewing a failed run
- **A dated changelog of behavior shifts.** When a fixture's behavior
  changes meaningfully — it starts failing, FS drifts under it, a finding
  becomes unrecoverable — append a dated line saying what shifted. The
  committed run logs are the audit trail; this is the human-readable
  summary the next person reads before re-running (§15).

### 3.6 Record-hint fixtures (`genre: "record-hint"`)

A `strip` fixture (the default genre) hides an answer the tree already
had. A **record-hint** fixture inverts that: the answer was never in
the tree — it lives in a historical record that FamilySearch's hinting
matched to the tree person with unverified confidence. Nothing is
stripped:

- `starting-tree.gedcomx.json` is the snapshot written by
  `strip --none`, corrected by hand as the next bullet says, and
  `unstripped-tree.gedcomx.json` is committed **identical** to it, so
  `snapshot --check` can still audit upstream drift (a hand correction
  shows there as drift). `e2e.author validate` enforces the equality and skips the
  presence mirror (expected findings are extra-tree by definition).
  `make e2e-validate` and the harness's corpus test enforce it too, on
  every push, through `lint_fixture`, and both fail a record-hint
  fixture with no unstripped tree.
- **A research fixture's starting tree is the snapshot corrected by
  hand wherever its README or records show it wrong** (lead,
  2026-11-27). A research task assumes the tree's facts, relationships
  and attached sources are correct; checking them is a separate task. So
  a research fixture — record-hint or `strip` — carries **no deliberate
  distractor** in its tree. Remove the wrong content; write in a
  corrected value only when no finding asks the agent to find it and a
  source already attached in the starting tree attests it. Leave in what
  the records do not settle, and say so in the README. On a record-hint
  fixture, edit both tree files identically so the equality above holds.
  On a `strip` fixture, the wrong content is in the unstripped tree too:
  remove it from `unstripped-tree.gedcomx.json` and from the starting
  tree alike, so a later `strip` re-run (§3.3) derives the corrected
  starting tree rather than restoring the error. The README says what
  was corrected by hand and why, under its own heading (§3.5).
  Tree-checking fixtures, whose question is whether the
  tree is right, are the exception: their wrong content is the thing
  under test.
- Findings drafted from an unverified hint record are a **draft
  pending adjudication**: a genealogist must confirm the hint record
  concerns the tree person before the fixture's grades are trusted.
  The three outcomes: **(a)** true match — keep the findings;
  **(b)** the objective is answerable from other records — edit
  `expected-findings.json` to the correct answer; **(c)** false match
  with no findable substitute — replace the findings with a
  `polarity: "avoid"` guard naming the claim the agent must not
  assert, plus a `required` recover finding that the agent documented
  the negative conclusion (§3.4.1). Say in the fixture README which
  state the fixture is in, and record the hinted persona and the
  identity call in `fixture.json`'s `hint` (§3.6.2).
- **The adjudicator may use `packages/engine/mcp-server/dev/try-*.ts`
  against live FamilySearch to *retrieve* records** — collections search,
  record search, record read, image read. **The identity judgement stays
  human:** no tool output decides whether a hint record concerns the tree
  person. A tool path for this retrieval does exist and is permitted; any
  statement that there is "no tool shortcut" describes the judgement, not
  the retrieval. The alternative this beat was hand-only retrieval, meant
  to keep a fixture's ground truth independent of the tool path the
  benchmark measures; the required ark plus a human identity call already
  carry that load, at a fraction of the per-card cost. Record in the
  fixture README that retrieval was tool-assisted, so the next reader can
  weigh it.

#### 3.6.1 Citation shape for documented negatives (decision)

A resolved-negative (outcome (c) above) makes two different claims,
and they do not take the same citation:

- **The disproving record** — whatever real record makes the hint
  implausible or contradicted (an age impossibility, a date that
  postdates a marriage, a directly-examined record that turns out to
  be someone else). This is a real, ark-able record.
- **The absence** — "no record in the collection establishes X." By
  definition there is nothing to point an ark at.

Once a resolvable ark is required on record-hint resolutions, that
requirement attaches to the **disproving record only**.
Write it into the `avoid` finding's or the paired required finding's
`supporting_sources` as a literal `ark:/61903/...`. The absence claim
itself is written as plain prose — ideally naming the collection and
date range searched — and is not required to carry an ark; none
exists to cite. A fixture satisfies the ark requirement as long as
*some* `supporting_sources` entry, on some finding in the fixture,
carries the disproving record's ark — the absence sentence riding
alongside it with no ark is not a gap.

**The ark must be the full `ark:/61903/...` path — not the bare
`XXXX-XXXX` id** (decision, 2026-08-02). A naive
`\b[A-Z0-9]{4}-[A-Z0-9]{2,4}\b` id-shaped token matches on collection
date ranges alone (`Czech Republic, Church Books, 1552-1981` reads as
one), and a FamilySearch tree PID is shape-identical to a record ark
id — so the cheapest way to satisfy a bare-id lint is pasting the
fixture's own `source_pid`, which carries zero record provenance.
`validate_fixture.py`'s `record_hint_citation_errors` enforces the
full-path form for this reason; it cannot verify the ark actually
resolves to the record claimed (CI holds no FamilySearch token) —
what it buys is that a false citation becomes checkable in one click
by a human reviewer instead of invisible.

**When the resolution rests on reading the original page images**, the
fixture declares it with `"image_basis": true` in `fixture.json`, and
then the full-ark requirement above is raised to an **image** ark:
at least one `supporting_sources` entry, on some finding, must carry an
image ark. The ark taxonomy is settled — image arks are `3:1:` or
`3:2:` in their two path segments, while `1:1:`, `1:2:`, `2:5:` and
`4:1:` are indexes, not images (the first segment is what distinguishes
an image; `1:1:` vs `1:2:` is a difference in indexing, not the
index/image split). An index ark, or an image ark that appears only in
the fixture's `README.md`, does not satisfy the flag — the image ark
must be in `expected-findings.json`, since that is the ground truth the
judge and a reviewer read. This is a **declared** flag rather than a
detector run over README prose: a prose claim that an image was read
can be satisfied in prose, so the author asserts the image basis
explicitly and the linter checks the citation that backs it. When the
flag is `false` or absent the bar is unchanged — one full ark anywhere.
A non-boolean `image_basis` (`"true"`, `1`, `null`) is a hard `ERROR`,
because truthiness-coercing it would let `"false"` enable the check and
a typo'd string silently disable it.

#### 3.6.2 The hint persona and the matcher truth set (decision)

Every resolved record-hint fixture carries a top-level `hint` in
`fixture.json`:

```json
"hint": {"persona_ark": "ark:/61903/1:1:XXXX-XXXX", "identity": "same"}
```

`persona_ark` is the record persona FamilySearch hinted, as a full `1:1:`
record-persona ark — never a `1:2:` record ark, a `3:1:`/`3:2:` image ark,
a bare id or a tree PID. `identity` is `"same"`, `"different"` or
`"unresolved"`. A fixture with no hint persona writes an explicit
`"hint": null` (`thomas-seaver-other-wife`, authored in the avoid-pair
shape from the start); an absent key is a hard `ERROR`, so a fixture
cannot drop out of the truth set unnoticed. A draft (its README still
carries `DRAFT PENDING ADJUDICATION`) is exempt, like the §3.6.1 ark rules.

**`identity` is the genealogist's identity judgement, never derived from
the outcome number.** It answers one question — is this persona the tree
person (`source_pid`)? The outcome number answers another — what do the
fixture's findings become? They can diverge, and routinely do on outcome
(b), which `/resolve-record-hint` calls outcome 2:
`victoriana-vasquez-marriage` is outcome (b) because the hinted 1875
record is a velación rather than the marriage, yet the persona is her, so
`same`; `grigory-kokosha-death` is outcome (b) because the death entry is
genuine but the index cannot carry the identification, so `unresolved`.

**`make matcher-accuracy` scores only `same`/`different` pairs**, through
`matchPairs` in `packages/engine/mcp-server/src/utils/matcher.ts` — the call
`same_person` and ranking make, so there is no second scoring path to
drift. It measures whichever matcher `~/.familysearch-mcp/config.json` names. It lists `unresolved` and `null` fixtures as skipped, with a
count. The record documents it fetches go in the gitignored cache
`dev/.matcher-cache/` under `packages/engine/mcp-server/`; FamilySearch
record payloads are never committed. It needs a FamilySearch login, so no
CI job runs it.

**The check is a floor, not a pinned value.** It exits non-zero when the
AUC falls below `MIN_AUC` (environment variable, default `0.65`). It also
exits non-zero when no pair could be scored, when either class is empty
(the AUC is undefined without both `same` and `different` pairs), or when
any labelled fixture could not be scored, so a run that silently scored
less than the truth set cannot pass. There is no committed baseline
file: the label set grows with every resolved hint fixture, so a pinned
AUC would move with each resolution and fail on new labels rather than on
a regressed matcher.

**The blind-bundle digest ignores `hint`:** `blind_bundle_digest` hashes
`fixture.json` without it (`_DIGEST_IGNORED_FIXTURE_KEYS` in
`eval/harness/e2e/blind_bundle.py`; §7.4), so writing or correcting a hint
does not orphan an earlier grade's stamp.

---

## 4. Fixture Tags

Every fixture's `tags` object carries at least three dimensions so
the suite isn't N variations of the same shape:

| Tag | Examples |
|-----|----------|
| `question_type` | `parents`, `siblings`, `children`, `spouse`, `birth_date`, `death_date`, `birthplace`, `occupation` |
| `era` | Decade (`1850s`) or century (`19c`) |
| `geography` | Country (`US`) or US state/county (`US-VA`, `US-NY-Albany`) |

Authors may add more tag dimensions as the suite grows
(`record_type`, `ambiguity_level`, etc.). Tags are cross-run reporting
metadata consumed by `e2e-corpus` (at the `old-server` tag) (§9); the per-invocation console
roll-up does not display them (§7.4 blind-grading constraint).

---

## 5. Entry Point: The `/research` Skill

Autonomous e2e tests invoke the agent via the same entry point a production
user would type: the `/research` skill. The harness opens the run with one
user message of the form (single-ask fixtures do not; they send the patron's
message verbatim, see §16):

```
/research --autonomous <researcher_question>
```

When the fixture bundles provided documents, the message also names them (§6.2).
After that, under the default `--step-mode unattended`, the harness is a simulated
researcher: it answers each turn with what `next_reply` (`eval/harness/e2e/turn_loop.py`)
returns: `/research --autonomous Continue.` at each offer (`UNATTENDED_CONTINUE`; the
flag rides on every reply so the router keeps passing `userPresent: no`), or a bare
"Wrap it up." at the plan offer after a planning round; `--wrap-up-after` swaps in "Wrap it up." after a named step. A turn that is not a
wrap-up and ends cleanly on a question for the researcher, while research is left (it
did not run proof-conclusion and the project is not completed), is answered with the
fixture's own `researcher_question`, at most once per run. The run ends when the
simulated researcher sends no reply (section F of the
research step-mode spec lists when) or one of §6's stop signals ends it.
`--step-mode step` runs one turn and sends no reply. `unattended` replaced `job` on
2026-11-24, when "Keep going" was retired; older run logs record `usage.step_mode: "job"`
and still load.

**Only the router reads the flag.** No other plugin body contains `--autonomous`:
`git grep -ln -- '--autonomous' old-server -- packages/engine/plugin/` lists only the router. These
rules in `research/SKILL.md` branch on it; find them with
`git show old-server:packages/engine/plugin/skills/research/SKILL.md | grep -n -E -- '--autonomous|autonomous run'`:

- **A trigger.** The description's trigger list names "any message with `--autonomous`".
- **Always a job.** §"Bounded request or job" says "`--autonomous` is always a job":
  the bounded-request list does not apply, so a fixture question shaped like a
  bounded ask ("Did X and Y have a son named Z?") is routed as a job from project
  state, one step per turn, rather than handed straight to the step that owns a
  single deliverable.
- **No researcher present.** On an autonomous run the router hands `userPresent: no`
  to three agents. `@plugin:search-external-sites` "gets `no` only in an autonomous
  run" (§"One step per turn"), and its spawn fields say "`no` in an autonomous run,
  otherwise `yes`". `@plugin:person-evidence` gets
  it on a "Wrap it up." turn too: "On a "Wrap it up." turn and in an autonomous run,
  pass `userPresent: no`" (§"One step per turn"), and its spawn fields name the same,
  "turn and in an autonomous run". `@plugin:question-selection` gets it only in an autonomous
  run, so an objective holding several facts gets a question for the first one instead
  of an ask nobody answers. The rules are there so an e2e run never waits on an
  external-site capture nobody will upload. The research unit suite checks that the router sends
  the field to search-external-sites on the opening turn of an autonomous run
  (`ut_research_ue1`, tag `delegates-user-present-no-external`), and to question-selection
  on the opening turn of an autonomous run with an objective and no questions
  (`ut_research_uq1`, tag `delegates-qs-user-present-no`). A spawn later in a
  run is checked by nothing, and an agent reads a missing field as `yes`:
  `eval/runlogs/e2e/clark-parents/run-2026-11-04_10-52-03.json` spawned
  search-external-sites without it, and that plan item stayed `in_progress` waiting
  for a capture.

Of those three, search-external-sites and question-selection read the `userPresent`
field, not the string; person-evidence receives it but does not read it. The e2e
orchestrator writes no delegation, so it cannot pass `userPresent: no` itself: the
flag is how an e2e run gets it. That is why the flag stays as e2e's opening (lead,
2026-11-10); decision 22 of the step-mode spec records that ruling, which rescinded
the earlier plan to retire the flag. Removing it would also change what every
committed run log was produced under. The harness adds no test-mode system prompt.
Where e2e still departs from production (among them the flag-gated rules above,
the tool blocks in §6.1, the hosted completion halt §6 does not emulate, and the
hosted alpha's own system prompt, §16.5), those sections say so. How a patron's
message, which carries no flag, is routed is measured by the single-ask panel
(§16, `e2e-single-ask` (at the `old-server` tag)), not here.

`/research` is specified separately. For the contract that matters
here:

- It primes the agent on the GPS workflow (question-selection →
  research-plan → search-records → `extraction_append` (text sources via
  `record-structurer`) →
  conflict-resolution → proof-conclusion, iterating as needed)
- It instructs the agent to read `research.json` and decide the
  next sub-skill based on state
- It runs one step per turn and ends the turn on a "Continue with …?" offer,
  except after a step that ends on a question only the researcher can answer, a
  final conclusion, or a step that found nothing further to do (§"One step per
  turn" in `research/SKILL.md`). A "Wrap it up." turn runs §"Wrap it up" in that
  one turn. The harness answers as above.

---

## 6. Execution Pipeline

**There is no full-suite flag and no tag sweep, by design.** `run_e2e.py`
requires `--test <fixture-id>` and runs exactly that one fixture. Runs are
expensive enough (§12) that an accidental sweep is a real cost event; driving a
batch needs an explicit shell loop and a budget decision, not a one-word flag.
(A `--tag` sweep existed until 2026-07 and was removed for this reason.)

**Suite economics — scale by the mean, not the median.** Measured 2026-08-20
over the 157 committed e2e runlogs: median ~**$7 / ~53 min** per run. **24 carry
no `total_cost_usd`** (all timeouts, plus a few `error`/`inactivity`), so the
**$1,142.74** recorded total spans 133 runs, while `duration_ms` spans 144; the
13 runs carrying neither a cost nor token counts carry no `duration_ms` either.
Two ways fill the gap, and they are complementary, not rival: the pooled $/min
imputation used here historically (~$0.1504/min), and the flat per-token estimate
the spend line of `e2e-corpus` (at the `old-server` tag) now applies (`e2e/pricing.py`), which recovers the
11 null-cost runs that still carry token counts (≈$123) and names the 13 that
carry neither as unrecoverable rather than imputing them. Prefer the per-token
estimate where token counts survive — it is calibrated (median ~0.90x recorded,
`e2e-corpus` (at the `old-server` tag)); the $/min figure is the fallback for the
tokenless tail, and its minutes come from `usage.timeline` (`duration_ms` is null
for every run in that tail), which covers 10 of the 13; the remaining 3 carry no
wall-clock signal and are unmeasurable by either method. The means are ~**$8.59**
and ~**59.9 min**, so a 20-fixture pass is about **$172** and **~20 h serial**.
Budget a suite at the mean, and run `e2e-corpus` (at the `old-server` tag)
for the live figure rather than this snapshot. Nothing enforces a budget — see
the `max_cost_usd` note in §6 step 5.

1. Harness loads fixture, builds a fresh temp project directory.
2. Copies `starting-research.json` and `starting-tree.gedcomx.json`
   into the temp dir. Mirrors `old-server:packages/engine/plugin/skills/` into
   `.claude/skills/` so the agent can invoke them.
3. Invokes the Claude Agent SDK with:
   - `cwd` = temp dir
   - User message = `/research --autonomous <researcher_question>`
   - Allowed tools = all real MCP tools + `Read`, `Write`, `Edit`,
     `Glob`, `Grep`, `Skill` — **except the tree-reading tools blocked
     by §6.1.**
   - Real MCP server (not the mock used by unit evals). FS auth
     comes from `~/.familysearch-mcp/tokens.json` on the host.
   - The main thread runs `packages/engine/old-stack-runtime/main-thread.json`'s model and
     effort (`--agent-model` / `--effort-level` override them); each agent runs
     its own file's.
4. Harness monitors the SDK message stream and periodically reads
   `research.json` to detect the completion signal.
5. Stops on whichever fires first:

   | Signal | `stop_reason` value | Condition |
   |--------|---------------------|-----------|
   | Project completed | `completed` | `research.json::project.status == "completed"` |
   | Inactivity | `inactivity` | No SDK message at all for `caps.inactivity_seconds` (silence), OR no *progress* — no assistant text and no tool call/result — for `caps.progress_stall_seconds` while the stream stays alive (the **progress watchdog**: a stall can keep emitting non-progress messages, so a plain silence timer misses it) |
   | Wall-clock cap | `timeout` | **Active** (monotonic) elapsed time > `caps.wall_clock_seconds` |
   | Tool-call cap | `tool_cap` | Total tool calls > `caps.tool_calls`. The run ends at the first SDK message after the crossing call, and the label outranks a `cost_cap` the final message would set. |
   | Turn cap | `max_turns` | SDK turn count > `caps.max_turns`. On a step run `num_turns` arrives per turn, so the host sums it across the run and sends no further reply once the sum crosses the cap |
   | Cost cap | `cost_cap` | Cost (the session's running total) > `caps.max_cost_usd`. **Label only — this does not stop a run, a step run included: the host keeps replying past it.** A later turn cap, tool cap or SDK error still stops the run and replaces the label. See note below. |
   | SDK natural end | `natural_end` | Voluntary end with `project.status != "completed"`: the simulated researcher sent no reply to the last turn (`next_reply` — no "Continue with …?" line, a finished wrap-up turn, a repeated step, or its reply cap). Runs made before step mode phase 2 reached it after the continue-nudge budget was exhausted (or a nudge made no progress) — see note below |
   | Harness error | `error` | Unhandled exception in the harness or SDK |
   | **Genealogy MCP surface absent** | `mcp_unavailable` | The CLI's `system`/`init` message reports the `genealogy` server `failed` / `needs-auth` / `disabled`, or does not list it at all; **or** the mid-run backstop sees `CONSECUTIVE_TOOL_SEARCH_MISSES` no-match `ToolSearch` results with no `mcp__` call dispatched in between. A *matched* lookup does **not** clear that count — tool search defers the built-ins too, so matching one of those is no evidence about the genealogy surface, and treating it as such let a dead server starve the counter indefinitely. **This run writes no files — see the retention rule below.** |
   | **Host slept** | `host_slept` | The heartbeat (`SleepDetector`) counted `usage.counted_sleep_seconds >= caps.inactivity_seconds` of host sleep. Outranks the cap/watchdog reason it replaces (`timeout` / `inactivity`) and `completed`, because on Windows `time.monotonic()` advances through Modern Standby, so the sleep is billed against the wall-clock cap and the run is cut mid-standby. **This run IS committed but is not graded and is excluded from outcome rates — see the retention rule below.** |

   The `caps.*` values default to those in
   `eval/harness/e2e/orchestrator.py` (`FixtureCaps`), which a fixture may
   override per key (§3.1). The caps a past run actually used are recorded
   in its run log at `usage.caps` — the six enforcement caps. Runs made before
   step mode phase 2 also had `max_continue_nudges`, outside that block, with
   `usage.continue_nudges` recording how many were spent. A turn-cap hit the SDK reports as an
   error result (rather than a clean `max_turns`) is reclassified to
   `max_turns`.

   **`mcp_unavailable` writes no run-log files at all** — the harness prints the
   error and exits non-zero (`2`, matching the other "this run never happened"
   exits, not `1` = "a test failed"). None of §8's artifacts is written, no
   `E2eResult` is constructed, and **the judge is never called**. "This run never
   happened." The init-message abort is command-proved by the `agent-smoke` (at the `old-server` tag)
   dead-stub arm; the ToolSearch backstop and the `run_e2e_test`
   fallback remain hand-proved only. Its dead-stub arm runs in no CI workflow;
   only its registration arm runs in CI (`server-tests.yml`).

   **The printed error can now name the server's own cause.** The
   SDK's `stderr:` callback never receives the MCP child's output — verified
   live against claude-agent-sdk 0.1.81, a stub that wrote to stderr and exited
   non-zero produced zero captured lines — so the CLI's per-server JSONL log
   under its platform cache dir is read instead, best-effort and bounded to the
   last 20 lines. A `genealogy_mcp_config()` tee/wrapper process was considered
   and rejected: it would insert a process layer into the one config preflight
   and the run deliberately share, and has to work on Windows.

   *Why this retention rule, and not the two obvious alternatives* — a settled
   decision, 2026-08-02. Every compliance, cost and recall figure in this repo
   is computed over `eval/runlogs/`, so what a failed run leaves behind is a
   load-bearing decision:

   - *Rejected — write the log and mark it ungradeable.* This needs
     `check_e2e_fixtures.py`'s grading exemption widened from *treeless* to
     *treeless-or-`mcp_unavailable`* **and** a `corpus_report.py` filter: two
     extra sites where a miss silently skews every number in the repo. Writing
     nothing needs neither, which is precisely why it was chosen.
   - *Rejected — treat it like any other run.* That books an environment failure
     as a genealogical `fail`, which is the confusion this stop reason exists to
     end, and still pays for an opus judge call. Note the judge's own
     `final_tree is None` guard does **not** catch this: `build_workspace` copies
     the fixture's starting tree into the workspace, so an aborted run *has* a
     tree.
   - *Cost accepted:* nothing survives for forensics — no `narration`, no
     `tool_calls`, no run log at all. Root-causing **why** a
     server fails to start is deliberately out of scope; this reason exists to
     make the failure legible and cheap, so that the root cause can be chased
     against clean signal instead of a 90-minute ambiguous `fail`.

   Detection targets **absence, not an error reply.** In the three runs this was
   built from, the agent made zero `mcp__` calls out of 275 — the tools were
   simply not in the session, so no "tool not found" was ever returned, and with
   `ENABLE_TOOL_SEARCH` deferring the genealogy schemas the only visible symptom
   was `ToolSearch` answering "No matching deferred tools found". Measured on the
   same CLI: the init message advertises **0** `mcp__genealogy__*` tools even on a
   perfectly healthy run, so a detector keyed on tool-name presence would fire on
   every run — the server list is the only sound signal.

   **`pending` is deliberately not an abort**, and that is measured rather than
   cautious: a *healthy* server's init arrives at ~11s still reading `pending`
   (it settles to `connected` at ~25s), while a server that died at startup has
   already settled to `failed` by the time its init arrives. A
   `status != "connected"` assert would therefore have aborted **every healthy
   run**. A `pending` that never resolves, or a dead server that settles late,
   falls through to the `ToolSearch` backstop. The check is also scoped to the
   `genealogy` server by name: the same list carries the operator's own
   claude.ai connectors, which routinely report `needs-auth`. Thresholds and
   their calibration against the incident: `e2e/mcp_health.py`.

   **`host_slept` retention: committed, ungraded, rate-excluded** (lead ruling
   2026-09-29). Unlike `mcp_unavailable`, a slept run *is* committed
   — the `run-` prefix, so the operator can see why a run dropped out of the
   rates — but the judge is skipped (`verdict: "skipped"`), so it costs no opus
   call and books no genealogical grade. It is excluded from outcome rates the
   same way every `skipped` run is (it sits in the `skipped` recall/gate bucket,
   out of pass/fail); `corpus_report.py` additionally names how many of those
   skips were `host_slept` so a slept host is not read as that many agent
   crashes. Why relabel rather than rescue: on Windows `time.monotonic()`
   advances through Modern Standby, so the sleep is billed against the wall-clock
   cap and the run is cut mid-standby with only a fraction of its budget spent on
   real work — grading it would measure the power settings, not the agent.
   Extending the cap and resuming was rejected: surviving a long standby is
   unverified, and it rewrites the wait loop. The caps and watchdogs stay on raw
   monotonic; only the *label* changes, decided by the pure `sleep_relabel`
   helper (`orchestrator.py`) so the stop decision is unit-testable without the
   SDK loop. **Nothing checks the live behaviour** — no CI job sleeps a Windows
   machine; the guarantee rests on the injected-clock unit tests alone.

   **`cost_cap` is a post-hoc label, not an enforced cap.** A step run could stop at
   the first step boundary after the cap fires, by not replying, and deliberately
   does not: that would reverse the decision at the end of this note, and would have
   cut short runs that pass today — 19 of the 232 committed runs went past $15
   (2026-11-04), among them all four `hannah-earnest-children` runs over it, each a
   pass. Reopening it is the lead's call. The check reads
   `message.total_cost_usd`, which exists only on the SDK's `ResultMessage` —
   the message that arrives once the run (now: the step) has *already finished*
   and the money is already spent. All **eleven** `cost_cap` runs in the corpus ended with the
   SDK's own `end_turn` and `is_error: false`; none was interrupted — spend ran
   to **$15.78–$21.50** (median $16.99) against a $15 cap. Two things block real
   enforcement, so
   it was left as-is rather than half-built: there is no per-model price table
   for agent models (`judge.py::JUDGE_PRICING` covers judge models only, and a
   run spans the parent plus each subagent on its own `.md` pin), and subagent
   tokens never appear in the main message stream at all — so an in-flight
   estimate would systematically under-count and a `$15` cap would fire somewhere
   north of `$15` by an unknown margin. Treat `max_cost_usd` as a reporting
   threshold. Decided, not tracked: a cap that silently fires late is worse than
   a documented reporting threshold.

   **Agent `model:` pins interact with reasoning effort, and one pin is
   load-bearing.** Effort is per-agent too, since agent `effort:` was verified to
   bind on 2026-08-25 — but only `search-wikipedia` pins one (`effort: low`), so in practice nearly every step runs
   at the session effort and `model:` is the lever that has been used (each
   `old-server:packages/engine/plugin/agents/*.md`). So when one agent misbehaves at the
   run's effort level, repinning that agent — its model, its effort, or both —
   is the change that does not move every other step too. **When the repin below
   was made, effort was believed to be session-wide, so the model was the only
   lever available; it is not any more.** `record-extractor` (since retired) was repinned `claude-sonnet-5`
   → `claude-sonnet-4-6` on 2026-07-18 for exactly this: sonnet-5 hangs as a
   subagent at Cowork/e2e `effortLevel: high` — adaptive-thinking runaway, not a
   model defect, and fine at default effort. Capping its output at 8k instead was
   A/B'd over 5 tests and is non-viable: it either starves before the first tool
   call or runs away across turns (0 pass, ~20 min per test). The pin's known
   cost is ~0.24/3 mean judge score, concentrated in GPS classification nuance —
   the existing "blank columns produce no assertions" rule, and
   `informant_proximity` / `record_basis` calls; later record-extraction work
   added classification examples aimed at that drop.
   **Anyone running the reasoning-effort A/B (`gh issue list --state open --search
   "reasoning-effort A/B"`) must account for this**: a
   sweep that lowers effort changes the conditions that forced this pin, and a
   sweep that keeps `high` must not also repin the extractor back to sonnet-5.

   **No continue-nudge (step mode phase 2).** A run is a step-mode run (`--step-mode
   unattended` is the default) and nothing vetoes a stop: a step turn ends at its boundary on
   purpose, and the simulated researcher's reply, `next_reply`, continues the run (section F of
   the research step-mode spec). No Stop hook is bound, and a run writes neither
   `usage.continue_nudges` nor `usage.hand_back_classes`; `e2e-nudges` (at the `old-server` tag) leaves such
   a run out and says how many it left out. `test_e2e_step_mode_stop.py` fails if any
   harness module binds a Stop hook again. The hosted planes' completion halt is NOT
   emulated: they end the turn at the PostToolUse of the proof-conclusion call that
   completes the project (`completion_halt_summary`), so a completed e2e run still pays
   the closing relay call those planes no longer make, and its cost overstates a hosted
   one by that call.

   **Before phase 2** an autonomous run had to end at `project.status == "completed"`,
   and a `Stop` hook vetoed every voluntary yield before that (except on a session with
   no `research.json`) with one fixed continue text, bounded by
   `caps.max_continue_nudges` (40) and a no-progress guard. Before replying it
   classified the agent's closing words (`classify_hand_back`,
   `eval/harness/e2e/stop_checker.py`, which `nudge_report` still reads the committed
   runs with). The class is the FORM; the key counted in `usage.hand_back_classes` was
   the OUTCOME, and for a completion claim the two differ — no run log ever carries a
   `completion_claim` key:

   | class | form | counted as |
   |---|---|---|
   | `step` | ends with the literal `Next: <step>. Continue?` — the agent asking the patron | `step` |
   | `completion_claim` | ends with the literal `Research complete.` | `false_completion`, or `terminal_completed` when the project really is completed |
   | `silent` | anything else | `silent` |

   Runs from 2026-09-20 until U17 answered a `step` with **"Yes."** and a false
   completion with a request to verify with `research_query`; their
   `continue_nudges` count those replies too.

   **Hand-back form.** A fixed closing line (lead ruling, 2026-09-07), matched
   literally and nothing else. Free-prose matching was set aside: the predicate it
   replaced caught 15 of 41 real yields. On 2026-09-27 the line was retired
   from every prompt (`test_every_shipped_hand_back_literal_classifies`
   requires zero), so `step` should read **0** on runs since then and a non-zero is
   the model asking anyway; earlier runs carry it from `init-project` and
   `question-selection`. Do not loosen the pattern, and note that markdown emphasis
   around the line (`**Research complete.**`) does not match.

   **A declared blocker reads as `silent`.** `research/SKILL.md` names a genuine
   logged blocker as a third legitimate autonomous stop, but it names no next step,
   so the three-class taxonomy has no separate slot for it. Recorded here rather than
   left implicit; a fourth class is a live option if the distinction starts mattering.

   **What was NOT counted as a defect.** Of the five reasons the veto allowed a stop,
   only two were about the agent: budget exhausted and no-progress. A stop on a
   completed project, `mcp_unavailable`, and a missing `research.json` were recorded
   as `terminal_completed` / `terminal_mcp_unavailable` / `terminal_ok`, and a
   `completion_claim` on a completed project is a truthful completion, never a
   `false_completion`. `usage.continue_nudges` is the count of nudges issued;
   `usage.hand_back_classes` counts hand-backs including the terminal one, so a run that
   ended through the Stop hook carries one more entry than `continue_nudges`, and a run
   killed by a cap or an error carries no terminal class. Both are absent from runs made
   since phase 2; branch on key presence.

   **Stall-detect + resume.** A step-mode run, which is every `e2e-run` (at the `old-server` tag), ends
   on a stall rather than resuming (lead, 2026-10-26), with the turn named in the
   error text. The resume path is still in `_run_agent` for a run with no step mode,
   but no entry point turns it on: `run_e2e` always runs a step mode
   (`--resume-on-stall` was deleted with the veto) and the single-ask runner
   passes `resume_on_stall=False`. Only the stall tests drive it. There the harness closes the
   hung stream, waits for its CLI to exit, and only then
   **resumes the same session**
   (`fork_session=False`), bounded to 2 attempts — but only in a provably-safe
   state (no in-flight tool call), else it fails fast. The safe-state gate means
   a resume can't double-apply a non-idempotent write. Resumes are recorded in
   `usage.resumes`; the captured `usage.session_id` is what resume reloads.

   **Clocks.** The wall-clock cap and the inactivity/progress timers use
   `time.monotonic()`. On macOS/Linux it does **not** advance while the machine
   sleeps, so there a sleeping laptop can't masquerade as a stall and can't
   inflate the metric. On Windows it **does** advance through Modern Standby
   (S0 low-power idle), so there the caps and timers count standby: a sleep would
   otherwise end a run as `timeout`, or as `inactivity` / a resumed stall. The
   caps and timers still run on raw monotonic, but a run whose heartbeat counted
   `>= caps.inactivity_seconds` of sleep is **relabeled `host_slept`** (§6.5) at
   the abort — and, at the inactivity/progress resume decision, is stopped rather
   than resumed-as-a-stall. So the failure this section once warned
   was undecided — a slept laptop booked as a capability `timeout`/`inactivity`,
   or resumed as if it had stalled — no longer happens: it becomes an ungraded,
   rate-excluded `host_slept` instead.

   Detection is a heartbeat. While `_consume()` runs, a task ticks
   every 5 s and reads `time.monotonic()`. A gap between ticks above 60 s is
   sleep monotonic counted (the Windows case), and `gap - 5 s` of it is added to
   `usage.counted_sleep_seconds`, so one late tick adds nothing. Sleep monotonic
   left out (macOS/Linux) shows no such gap and is measured instead by the
   difference between the literal elapsed `time.time()`, recorded as
   `usage.real_clock_seconds`, and the monotonic elapsed. So:

   - `usage.slept_seconds` = `(real - monotonic) + counted_sleep_seconds`
     (≈ time asleep, on every platform);
   - `usage.wall_clock_seconds` = `monotonic - counted_sleep_seconds`, active
     time on every platform.

   A heartbeat was chosen over a third OS clock. `QueryUnbiasedInterruptTime`
   through `ctypes` is Windows-only, and whether it pauses in Modern Standby
   rather than only in S3 is unverified. The Kernel-Power 506/507 standby events
   need a subprocess and parsing, and are Windows-only too. The heartbeat is
   stdlib-only and OS-independent, and is unit-tested with injected clocks.

   Limits. A blocked event loop produces the same gap as a sleep, and no
   heartbeat can tell them apart; the guarantee is structural instead: the
   heartbeat starts with `_consume()` and is cancelled before `_run_agent`
   returns, and nothing inside `_consume()` or the SDK hooks it drives blocks
   for anywhere near 60 s. The one blocking wait there is the MCP-unavailable
   abort's stderr read (`read_mcp_stderr_lines`, up to nine 0.3 s `time.sleep`
   retries), which ends the run anyway. A longer blocking call added there later
   would be counted as sleep. And on Windows a standby **outside**
   `_consume()`, during workspace build or the judge call, is not detected: it
   still inflates `wall_clock_seconds` and `judge_seconds`. See eval/README.md
   "Keep the machine awake during a run".

6. **Regardless of which signal fired**, the harness reads the final
   `tree.gedcomx.json` and `research.json` from the temp dir.
7. The judge runs (§7).
8. Results are persisted under
   `eval/runlogs/e2e/<test-id>/run-<timestamp>.*` and committed.

### 6.1 Blocked tree-reading tools (research integrity)

The fixture strips the answer from the *local* `starting-tree.gedcomx.json`,
but **live FamilySearch still has it** — including the records already
attached to the subject person and the matches FamilySearch has computed
for them. So an agent that asks anything *keyed off the subject person*
gets the answer handed back without researching. That would make the
benchmark measure tree-reading, not GPS research.

**The principle:** block anything keyed off the **subject person** that
surfaces the answer; allow tools keyed off a record the agent had to find
first, and tools that read the local stripped tree.

In an autonomous run the harness **denies these tools for the entire run**
(a single-ask run does not, §16; a lite run has its own set, §17.3):

- `person_read` — reads the subject's facts/relationships off the live tree
- `person_ancestors` — reads the subject's parent chain off the live tree
- `person_search` — finds a person in the live tree by name
- `person_record_matches` — returns the records FamilySearch matched to the
  subject, which *include the answer records*, curated and keyed off the
  PID with no searching
- `person_person_matches` — surfaces tree persons matched to the subject
  (can leak a stripped relative in a parents/siblings fixture)
- `person_quality` — reads FamilySearch's quality issues for the subject's
  live profile; several issue sentences interpolate values off that profile
  (`{originalDate}`, `{originalPlace}`), so a stripped date or place can be
  returned verbatim
- `project_create` — given `personId`, reads the person off the live tree and
  returns their relatives by name. An e2e run always starts in an existing
  project, which `project_create` refuses, so no legitimate call exists, but a
  call naming a fresh folder would get past that refusal. Blocked by name, not
  on `personId`, so the hosted proto worker, which blocks by bare name only,
  mirrors the same block

The agent must recover everything through **records** (`record_search`,
`record_read`, `fulltext_search`, `image_search`, `image_read`,
`collections_search`), which is what GPS research is. **Not** blocked,
because they don't surface the answer off the subject: `record_person_matches`
/ `record_record_matches` (keyed off a *record* the agent already found),
`source_attachments` (confirms a found record's attachment — real GPS
work), and `person_warnings` (reads the local stripped tree only — no live
mode; lead ruling 2026-09-27).

> **The block is necessary but not sufficient.** Records that prove the
> answer may *already be attached* to the live subject, so `record_search`
> can surface them without genuine discovery — a leak the block can't
> close. Fixture authoring must account for this (see §3.5 / the testing
> guide): prefer answers that are findable in records but **not already
> concluded/attached** on the live person, so the recall really measures
> research. The proof-quality axis (§7) is the backstop that distinguishes
> "found the pre-attached record" from "did sound research."
>
> A project also extracts every indexed record attached to its subject
> before its first question, with no search at all. So a record that an
> expected finding cites by its `1:1:` ark, and that is attached to a
> subject person in the starting tree (at person, name or fact level, or
> on a relationship the subject is an endpoint of), is a leak unless `eval/tests/e2e/attached-evidence-allowlist.json`
> lists it for that fixture. The leak check,
> `test_e2e_attached_evidence.py`, fails on an unlisted one, on a stale
> entry and on a malformed one. An entry means the record is evidence
> the research legitimately starts from, such as the subject's own
> baptism, and its reason says which finding still needs the research.
> A record that would answer a required finding on its own is not an
> entry: changing that finding, or the fixture's genre, is the lead's
> call. A strip fixture may instead strip the source; a record-hint
> fixture never strips (§3.6).

**Why blocking is safe for `/research`.** First, the block lives **only
in the e2e harness** (`eval/harness/e2e/orchestrator.py`, a `PreToolUse`
hook on the Agent SDK options the harness uses). It ships in **neither**
the MCP server nor the plugin skills, so a normal `/research` invocation
in Cowork or Claude Code blocks **nothing** — all 31 tools are available.
The restriction is a property of how the *benchmark* drives the agent.

Within the benchmark, the three `person_read` / `person_search` /
`person_ancestors` tools are used only by `init-project` (which runs
*before* the benchmark — its output is the committed `starting-*` state);
no research-phase skill calls them. The two matching tools
(`person_record_matches` / `person_person_matches`) are used by
`tree-edit`, as an optional pending-hints convenience, and `tree-edit`
*can* run during `/research` via `proof-conclusion`. Blocking them may
degrade that hint-check inside a benchmark run — which is **acceptable
and intended**: surfacing the subject's FS-computed matches is exactly
the retrieval shortcut the block exists to remove, and the degradation
only ever happens in a benchmark, never to a real user. If a future
*research-phase* skill comes to depend on one of these tools for
something other than answer-retrieval, revisit this contract.

Enforcement is a `PreToolUse` hook (not just an allowlist), so it sees
each call with its arguments and denies by tool name. **A denied call
does not run, does not count toward the tool-call cap, and does not stop
the run** — the agent is told to use records instead and continues. Every
denied attempt is recorded in the run log's `blocked_tree_reads` array
(`{tool, args, blocked_by}` per entry, `blocked_by` ∈ `"tree"` |
`"fixture"` | `"shell"` | `"path"` — the last two are the opt-in
filesystem denials below; both add `reason`, and `"path"` adds the resolved
`path`), so a reviewer can see whether the agent *tried* to
shortcut research and which block source denied it. A non-empty
`blocked_tree_reads` doesn't invalidate a `pass` (the answer was still
earned from records, since the read was blocked), but it's worth a look.

**Per-fixture blocked tools.** A fixture may extend the universal block
with a `blocked_tools` array in its `fixture.json` (§3.1) — bare
advertised tool names denied for that fixture's runs by the same
`PreToolUse` hook, with the same semantics (denied call doesn't run,
doesn't count toward the cap, doesn't stop the run). Use it when the
fixture's *ground truth itself* is reachable through a legitimate
research tool — the canonical case is a fixture derived from a public
FamilySearch Wiki case-study article that names the answer, where
`wiki_search` would surface the article during ordinary planning.
Denials are recorded in the same `blocked_tree_reads` array with
`"blocked_by": "fixture"` (universal tree-block denials carry
`"blocked_by": "tree"`) so a reviewer can tell the two block sources
apart. Note the asymmetry this creates with production (`/research`
normally has the tool) and keep the list minimal — blocking a tool the
answer does NOT leak through just handicaps the benchmark.

**Filesystem denials (`--deny-shell`, `--deny-project-reads`).** Two
opt-in flags, both off by default, applied by the same `PreToolUse` hook
with the same semantics (the denied call doesn't run, doesn't count toward
the cap, doesn't stop the run). `--deny-shell` denies `Bash` and
`PowerShell`, recorded as `"blocked_by": "shell"`. `--deny-project-reads`
denies a `Read`, `Grep` or `Glob` whose target is under the project folder
— except under its `.claude/`, which holds the staged skills and agents —
and always allows `$CLAUDE_CONFIG_DIR/projects/**/tool-results/**`, where
the CLI spills an oversized tool result for the model to read back; a
`Glob` with no `path` is treated as the project root. Recorded as
`"blocked_by": "path"` with the resolved `path`. Both entries carry the
`reason` the agent was shown, which names the MCP route that replaces the
read: `record_read({recordId, resultsRef})` for a record or search sidecar
under `results/` and, in the same fixed message,
`sidecar_read({projectPath, ref: '<ref>#hits'})` for a `fulltext_search` one,
`sidecar_read({projectPath, ref})` for a verdict body under `evaluations/` or a
text upload under `uploads/`, `research_query` for `research.json`,
`project_context` otherwise. Each flag is recorded in the `usage` block (§8.1) because a run
with it on is not comparable to one without.

**Consequence for authoring:** a fixture is only valid if its answer is
recoverable *from records alone*. A real validity run (§14) proves
this — a run can only pass with these tools blocked, so an
answer reachable only via the tree will fail and the fixture won't validate.

### 6.1.1 Main-thread subagent-only tool block

The same `PreToolUse` hook enforces the per-context tool policy in e2e: no
member of `SUBAGENT_ONLY_TOOLS` — `image_read` and, since 2026-10-29, the
tools only agents hold (the plugin hook's `AGENT_ONLY_TOOLS`) — may be called on
the main thread. `image_read` returns a page scan as inline base64; the rest are
an agent's step. A main-thread call is the router doing an agent's work itself —
a shape observed in production.

**`extraction_append` is no longer in this set.** Extraction of a
FamilySearch-indexed record runs as code called from the main thread, and
`research/SKILL.md` declares the tool in its own `allowed-tools`, so a deny
would refuse the shipped route on every e2e run. The guard that retired with it
— catching the router substituting for a failed delegated spawn on the
unindexed path (now `record-structurer`) — is on the `nothing-checks` register
(`docs/architecture.md` §9.4 keeps that register as a label, not a table).

The discriminator is `agent_id` alone: **no skill declares `image_read`** in its
`allowed-tools`, so a delegated subagent is its only legitimate caller and every
legitimate call carries `agent_id`. The unit harness's third clause (the skill
declared the tool itself) can never fire for it. The block keys on
`SUBAGENT_ONLY_TOOLS` membership
(`is_main_thread_subagent_only_tool`) rather than the full per-skill
`subagent_only_violation`, which takes a `declared_tools` argument e2e cannot
supply. So e2e carries no declared-tools exemption: a future skill that
legitimately declares a guarded tool would be denied here too, and closing
that needs the predicate widened by hand.

Every member is enforced. Since 2026-10-29 the set is `image_read` plus the
shipped hook's `AGENT_ONLY_TOOLS` — the tools only agents hold, imported into
`context_policy` rather than copied — whose deny names the agents to delegate to.
None is declared by a skill. `image_read` is
declared by no skill and by no agent at all since
the `image-reader-opus` agent was retired, and
since `search-images` moved to `image_transcribe` (via `@plugin:image-reader` from
2026-07-17, directly since 2026-10-16) — so `agent_id`
presence alone discriminates for it, and a second tool added to the set is
covered here automatically.

The same hook also denies the shipped hook's `MAIN_THREAD_DENIED` tools, which no
agent holds and no step may call on the main thread: today `person_search`, because a
project starts only from a FamilySearch person ID. Its predicate is imported
(`context_policy.main_thread_denial`), and a denied call is recorded in
`blocked_context_calls` like the rest.

Semantics match the tree block — the denied call doesn't run, doesn't count
toward the cap, and doesn't stop the run. Here, continuing is the **intended**
response: the denial reason names a reachable recovery — read the page with
`image_transcribe`, which stages it and returns a ref `sidecar_read` reads — not a bare "stop", which
would end the turn with the goal unmet. The router must never read the scan
itself or retry another way (a deny that leaves the goal in place just relocates the substitution). Denied attempts are
recorded in a separate `blocked_context_calls` array
(`{tool, args, blocked_by: "context"}`), kept apart from `blocked_tree_reads`
because this is a write denied by a different guard.

The `image_read` arm is harness-only; the `AGENT_ONLY_TOOLS` arm ships in the
plugin hook too. The plugin ships a `PreToolUse` hook that binds on the
hosted path — **measured**, by `hook-smoke` (at the `old-server` tag) — and binds in Cowork, probed
live on 2026-07-30 (ADR-0005, deleted from main; see `docs/old-server.md`) for `Write`/`Bash` under a broader matcher. The
`.*research_append` arm entered the matcher 2026-08-21 and is unmeasured there;
Cowork is a different loader and has no instrument but a live
session (`old-server:packages/engine/plugin/hooks/hooks.json`; a deny binds even under
`bypassPermissions`). Its matcher is
`Write|Edit|NotebookEdit|.*device_commit_files|.*research_append|Agent|Task|.*(…)`: the raw
file-write tools, the device bridge's `device_commit_files`, `research_append`
(since the caller-ownership rules shipped), `Agent` / `Task`, for the fork deny,
and a final alternative naming every `AGENT_ONLY_TOOLS` and `MAIN_THREAD_DENIED` key. It still never sees an
`extraction_append`-shaped MCP tool call. Porting the `image_read` policy there was
**declined by lead ruling 2026-08-17** (ADR-0006, deleted from main; see `docs/old-server.md`) — declined, not pending. That
decline is scoped to `image_read`: do not re-file *it* without evidence the
sub-700 KB band is being hit. §6.1.1 covers `extraction_append` too, and ADR-0006
rules on neither it nor the band criterion, which an `extraction_append` port
could never satisfy.

This guard covers only the *main-thread* half of the `extraction_append`
policy. The complementary *delegate* half — a general-purpose or otherwise
unnamed subagent (anything but `record-structurer`, or the retired
`record-extractor` on a replayed run) making the write — is caught
post-hoc by `find_protected_writes_by_unnamed_delegate`
(the guardrail-enforcement spec's §11). That detector lists a main-thread
call among its "legitimate" cases, but only as an attribution class (a
main-thread call is not an *unnamed-delegate* bypass); this hard deny is what
actually forbids the router's main-thread call. The delegate half counts the
*attempt* itself — an unnamed delegate's call is a violation whether the write
succeeded, was rejected by validation, or errored for any other reason; it
does not key off `is_error` the way the main-thread half's denial
bookkeeping does.

The two halves are not enforced alike, and the difference matters when reading a
run: the main-thread half is **denied**, the delegate half is only **logged**.
`protected_writes_by_unnamed_delegate` is shadow-mode — deliberately not read by
`E2eResult.__post_init__`, so it never moves the compliance axis until its
false-positive rate is calibrated. A non-`record-structurer` delegate's
`extraction_append` therefore still succeeds today; it is recorded, not blocked.
The same detector now also records such a delegate's `research_append` to
`sources` or `assertions` — the same protected write by another door
(the guardrail-enforcement spec's §11) — likewise logged, never denied.
Beyond the detector itself, `e2e-guardrail-shadow` (at the `old-server` tag) reports this family across
the committed corpus, stored plus a `REPLAY=1` recompute, with the
attribution denominator; it stays a reported signal, not a graduation count.

### 6.1.2 Owned-section write block

The second arm that appends to `blocked_context_calls[]`, and the only one with
entries in the committed corpus. `research_append` writes a named section, and
`OWNED_SECTIONS` reserves some sections to an owning agent.

**This arm is caller-scoped, not main-thread-scoped**, which is the trap: it is
easy to describe as "the router doing a delegate's job" because that is the
`routed` rule, and miss that `owner_denied` has **seven**. `out_of_lane` fires
for a **named** subagent reaching outside the lanes `AGENT_WRITABLE_SECTIONS`
grants it; `declaration` fires on a routed claim, field-scoped rather than
section-scoped; and `owned_field` fires on a routed field keyed on presence
rather than on a claim value (`project.status`); `claim` fires on a conflict's
analytical product; and `owned_append` fires on a `questions` append from
anyone but question-selection; and `main_thread_field` fires on a
`project.objective` write from **any** subagent. All reach this array — the append happens before the rule
branch — so an entry here does not imply a main-thread caller. Most committed
entries are `routed`; at least one is `out_of_lane` (6 and 1 of 7 — measured at
7315364c).

**Unlike §6.1.1, this is not harness-only.** The shipped plugin hook holds the
same rule in Cowork and on the hosted path: `hooks/hooks.json` matches
`.*research_append`, and the harness does not reimplement the decision — it
imports the production predicates directly (`owner_denied`, `OWNED_SECTIONS`
from `harness/context_policy.py`, annotated at the import as "the SHIPPED hook's
predicate, not a copy"). So a denial here is the same denial a user would hit.

Entries carry `blocked_by: "context"`, exactly as §6.1.1's do. **Only `tool`
discriminates which of the two guards fired** — a reader cannot infer the arm
from `blocked_by`.

### 6.2 Provided documents (bundled external evidence)

Some evidence lives on sites the FamilySearch MCP tools can't reach
(Ancestry death certificates, Find A Grave, county-clerk PDFs). The real
`/research` flow handles these with a **human in the loop**: the agent
generates a URL (logged as an `external_site` entry, "awaiting user
capture"), the user saves the page as a PDF and uploads it, and
`search-external-sites` reads that PDF by its `capture_filename`. A
headless e2e run has **no human to upload**, and the e2e agent has **no
`WebFetch`** (deliberately — live pages drift, die, and rate-limit, so
they can't anchor a reproducible benchmark).

So a fixture may **bundle** the captures it needs:

- Place them in `eval/tests/e2e/<slug>/provided-documents/` (e.g.
  `findagrave-quass.pdf`).
- The harness copies each into the workspace's **`uploads/`** — exactly where an
  uploaded capture lands — and names them (`uploads/<name>`) in the user message
  so the agent reads the file instead of pausing to ask for an upload.
- The agent reads it as it reads any upload (`sidecar_read` or
  `image_transcribe` with `file: "uploads/<name>"`). No new MCP tool, no live
  network; the harness simply plays the role of the user who provides
  the documents.

A fixture defaults to **FamilySearch-recoverable** answers (provable from
records via `record_read` / `image_read` / `record_search` — no external
evidence needed). When a fixture genuinely needs an external document, it
**bundles** it here, so the run stays reproducible and fully automated.

A bundled document must be the *evidence*, never a statement of the
*answer* written for the agent — it stands in for what a user would have
captured, nothing more.

---

## 7. Grading

### 7.1 Judge Contract

The judge is a single LLM call against a committed prompt at
`eval/harness/e2e/judge_prompt.md`. Inputs:

- `researcher_question` (string)
- `expected_findings` (array, from `expected-findings.json`)
- `final_tree` (the agent's final `tree.gedcomx.json`)
- `final_research` (the agent's final `research.json` — only its
  `proof_summaries` are used, for the proof-quality axis)

The judge grades **two axes**:

- **Recall (the verdict).** For each finding, decide whether
  `final_tree` contains a semantic equivalent — tolerant of differing
  source IDs, date/place formatting, note wording, and person
  identifier variation (the agent may have created a new person record
  for "Robert Smith" rather than matching a hinted one). Recall is
  graded **from the tree only**: a finding that appears only in
  `proof_summaries` and not in the tree does not count.

  **Dates and places are graded by denotation, not by overlap.** Formatting tolerance
  covers different spellings of the same value (`~1820`, `abt. 1820`,
  `approximately 1820`); it does not cover a difference in precision or
  qualification. A tree date is `supported` only when it denotes the claimed
  date: a bounded or qualified date that merely *contains* the claim is
  `unsupported`, however tightly, including a range whose endpoint equals the
  claim. A tree date more precise than the claim and consistent with it
  (claim `1912`, tree `13 January 1912`) is `supported`. Where the finding
  itself states an approximate or bounded date, an equivalent approximation
  in the tree is `supported`. The same rule governs places: a broader
  jurisdiction that merely contains the claim — `Zulia, Venezuela` against a
  claimed `Maracaibo, Zulia, Venezuela` — is `unsupported`, and a more
  specific place consistent with the claim is `supported`. A renamed place at
  the same level is the same place: a tree carrying the modern
  `Salt Lake, Salt Lake, Utah` denotes a claimed
  `Great Salt Lake, Great Salt Lake, Utah Territory` and is `supported`.

  The rule is general, and the prompt states it once for every finding type.
  It matters most on `fact` findings, which the component derivation (§3.4.2)
  does not cover: there the judge's own `matched` is final, so the prompt also
  gives `fact` findings their rollup — every component scores, tagged
  `kind: "link"`, then any component contradicted makes the finding `"false"`,
  none supported `"false"`, some supported and some unsupported `"partial"`,
  all supported `"true"`. That is the same arithmetic the relationship table
  applies to `link` components; on a `fact` finding there is no `detail` tier
  to exclude. The rollup is scoped to non-`avoid` findings, as the derivation
  is (§3.4.2): on an `avoid` finding `matched: "true"` means correctly avoided
  (§3.4.1), which no component tally expresses.
  A bounded tree date reading as `supported` is how a run whose agent reached
  the opposite conclusion from the fixture came back `pass`.
- **Proof quality (advisory).** Grade the soundness of the agent's
  written proof statement (`proof_summaries`) for the question:
  exhaustiveness of search, conflict resolution, independent
  corroboration vs. single source, and whether the declared `tier`
  matches the evidence. This is a 1–3 score (or `null` when no proof
  summary exists). It **never gates the verdict** — recall is the
  objective axis, proof quality the subjective one, and we do not let
  the shakier signal flip the firmer one.

**Judge model.** The default is Opus (`claude-opus-4-8`) — semantic
equivalence of persons / dates / places is the core judgment, and a
smaller judge is weakest there. The judge runs once per fixture and
e2e is periodic, so judge cost is negligible. A fixture may override
the model via `fixture.json::model.judge` (e.g. a cheaper model for a
deliberate sweep); the default lives in `judge.py`, not hardcoded.

**Output is structured and fail-loud.** The judge model is constrained
to the §7.2 schema via the Messages API structured-output format, so the
response is valid JSON by construction. The harness then validates the
required keys and **raises rather than coerces** on any violation — there
is no best-effort fallback that could let a malformed verdict "parse"
into a silently wrong result.

**Recall is graded from the tree — the tree is the deliverable.** If the
agent recovered the answer but recorded it only in `research.json`
`proof_summaries` (or on a stub person the judge can't associate with
the principal), the recall verdict counts it a miss. Landing the answer
in the tree is an explicit success criterion of the GPS flow. (The
proof statement is still read — but for the *proof-quality* axis, not to
rescue recall.) `interpret-e2e-result` flags a recorded-elsewhere case
as an *agent* failure to act on, not a judge bug to ignore.

### 7.2 Judge Output

```json
{
  "per_finding": [
    {
      "finding_id": "f1",
      "matched": "true" | "partial" | "false",
      "agent_evidence": "<which tree element supports the match>",
      "notes": "<short rationale>",
      "components": [
        {
          "claim": "<the single claim this component covers>",
          "kind": "link" | "detail",
          "status": "supported" | "unsupported" | "contradicted"
        }
      ]
    }
  ],
  "recall_required": 0.75,
  "recall_total": 0.67,
  "verdict": "pass" | "partial" | "fail",
  "rationale": "<one paragraph overall justification of the recall verdict>",
  "proof_quality": {
    "score": 1 | 2 | 3 | null,
    "exhaustiveness": "yes" | "partial" | "no" | "na",
    "conflicts_addressed": "yes" | "partial" | "no" | "na",
    "corroboration": "independent" | "single_source" | "na",
    "tier_appropriate": "yes" | "no" | "na",
    "rationale": "<short justification of the proof-quality score>"
  }
}
```

| Field | Description |
|-------|-------------|
| `per_finding[]` | One entry per `expected_findings` entry |
| `matched` | `true` if recovered, `partial` if some details match but key facts diverge, `false` if absent. For a non-`avoid` `relationship` finding this is **derived** from `components`, not taken from the judge — see §3.4.2 |
| `components[]` | The claims the finding makes, each `kind` (`link`/`detail`) and `status` (`supported`/`unsupported`/`contradicted`), marked from the tree. Only `link` entries score; a date the finding requires is tagged `link` (§3.4.2) |
| `matched_model` | Present only when derivation overrode the judge: the label the model originally emitted |
| `agent_evidence` | Pointer into `final_tree` showing where the match was found (free text) |
| `recall_required` | Fraction of `required: true` findings that matched (treat `partial` as 0.5). **Derived by the harness** from `per_finding` on every graded run (`_recall(required_only=True)`), not taken from the judge — see below |
| `recall_total` | Fraction across all findings. **Derived by the harness** the same way (`_recall(required_only=False)`) — see below |
| `verdict` | `pass` if all required matched; `partial` if some required matched (or matched/partial); `fail` if none. **Derived by the harness** from `per_finding` (`derive_verdict`), not taken from the judge — see below |
| `rationale` | Free-text summary |

A fourth verdict value, **`skipped`**, is written by the *harness* rather
than the judge: the judge never ran, either because the agent crashed before
producing a tree or because `--skip-judge` was passed. It is not a grade —
a `skipped` run has nothing to grade and is exempt from the §7.4 grading
gate, and its artifacts are written with the gitignored `scratch_` prefix
(§8).

When the §3.4.1 avoid-guard fires, the persisted `judge_output`
additionally carries `avoid_guard.forced_false` (per overridden finding: its
`finding_id`, the `branch` that fired, the final-tree `person_ids` involved,
and the `evidence`), the affected
findings' `notes` gain an `[avoid-guard]` annotation, and
`recall_*`/`verdict` reflect the recompute.

Likewise, when §3.4.2's component derivation overrides a relationship
finding, the persisted `judge_output` carries
`component_derivation.overrides` (per finding: the model's label and the
derived one), the finding keeps the model's label as `matched_model`,
its `notes` gain a `[component-derivation]` annotation, and
`recall_*`/`verdict` reflect the recompute — in **both** directions, not
downgrade-only. `matched` on a non-`avoid` `relationship` finding is
therefore a derived field: read `matched_model` to see what the judge
itself said.

Independent of both guards, the run-level roll-up itself —
`recall_required`, `recall_total`, `verdict` — is derived by the harness
from `per_finding` on **every** graded run, inside
`apply_component_derivation`, whether or not either guard changed a label
(neither guard fires on a fact-only fixture, so without this step the
recompute was skipped and the model's self-reported roll-up shipped
unchecked). When the recompute disagrees with what the model reported, the
persisted `judge_output` carries `verdict_derivation`
(`{"model": {...}, "derived": {...}}`, naming only the fields that
changed — `verdict`, `recall_required` and/or `recall_total`, the two
recall fractions compared with a `0.011` tolerance so a model's rounded
`0.67` for an exact 2/3 is not recorded as a disagreement). Runs committed
before this derivation was added are not rewritten; 19 of 188 committed
runs carried a verdict the deterministic layer disagrees with.

### 7.2.1 The three axes

A run is graded on **two independent axes**, and reported with a third field
that combines them. They are separate because a run can get the genealogy
completely right while bypassing the process guardrails, and collapsing that
into one boolean made a correct run and a wrong one read identically —
which the compliance/correctness axis split fixed.

| field | values | meaning |
|---|---|---|
| `verdict` | `pass` \| `partial` \| `fail` \| `ungraded` \| `skipped` | **Genealogical.** The judge's recall conclusion (§7.1), `ungraded` when the judge raised an exception (tree exists but was never graded — can be re-graded), or `skipped` when the judge didn't run (no tree). Never modified by anything else. |
| `compliance` | `pass` \| `fail` | **Process.** Whether the GPS guardrail skills actually ran — see §7.5. |
| `guardrail_bypass_violations` | `string[]` | The specific bypasses, when `compliance` is `fail`. Top-level, not inside `judge_output`: it is a harness fact, and `interpret-e2e-result` is forbidden to read judge output at all. |
| `outcome` | `pass` \| `partial` \| `fail` \| `ungraded` \| `skipped` | **The gate**, and it is the `verdict` — nothing else. Through `harness_schema_version` 5 it was `fail` whenever `compliance` failed, else the verdict; the §8 post-run compliance detectors were demoted from the gate on 2026-09-25 and now report on the compliance axis alone. The process exit code still keys on this, so a run that bypasses a guardrail exits green and the exit code reveals the verdict — the accepted cost, recorded in the guardrail-enforcement spec, §8. A log at 5 or below stores the old fused value; readers re-derive rather than reading the stored key (`axes_from_runlog`). |
| `harness_schema_version` | integer | `9` for the current shape. At `9`, `compliance` is strictly **looser** than at `8`: the same_person arm ("tree person '<id>' is new this run and has a person_evidence link, but 'same_person' was never called …") is retired, since `research_append` refuses an unscored link at write time, so a v1–v8 log can store a violation this code no longer raises (`e2e-corpus` (at the `old-server` tag) files it under `same_person (retired at v9)`, and `--recompute` lists the run under "TODAY's detector clears a violation the run recorded"). `outcome` does not move across `9`. At `8`, an `Agent`/`Task` call's `response_summary` carries the subagent's **full** return rather than its first 500 characters (bounds `_RUNLOG_AGENT_STRING_MAX` 8,000 and `_RUNLOG_AGENT_MAX_CHARS` 12,000, that tool only). The two are indistinguishable from the entry shape, so **branch on the version** before treating a v7-or-earlier `Agent` summary as complete — a relay-fidelity reader that does not will score the log's own truncation as content the relay dropped. Measured at bb3ee21c0 over the 203 committed e2e runs: 834 `Agent` strings truncated, median 2,274 / p95 7,092 / max 21,578. At `7`, `compliance` is strictly **looser** than at `6`: a typed `Agent`/`Task` spawn of a guardrail arm's name credits that arm as a `Skill` call does, a namespaced `Skill` name (`genealogy-research:<skill>`) credits too, and a protected write made by its owning agent is never a shadow violation, so a v1–v6 log can store a "was never successfully invoked" violation this code no longer raises (`corpus_report.py --recompute` re-derives it and lists the run as "stored N -> recomputed M" under "TODAY's detector clears a violation the run recorded" — the detector got looser, not the run better). `outcome` does not move across `7`. At `6` and above, `outcome` is the `verdict` alone; at `5` and below it is the old fusion (`fail` whenever `compliance` failed), so a v1–v5 log stores a value this code does not agree with and every reader re-derives it. At `5` **and above**, `response_summary` for `image_transcribe` calls preserves the full `transcription` field, bypassing both the per-string cap (`_RUNLOG_STRING_MAX`, 500 chars) and the backstop (`_RUNLOG_MAX_CHARS`, 4000 chars). At `4` and below, that field was truncated at 500 chars, though the transcriptions were often many times longer — so extraction-accuracy audits could not see what was read (`e2e-transcription-join` (at the `old-server` tag) reports the current count of truncated captures over its window). The two are indistinguishable from the entry shape — `response_summary` stays a string — so **branch on the version before treating a v4 `image_transcribe` summary as complete**. A `4` log **may or may not** carry `tool_calls[].result_chars`, `usage.message_usage`, `usage.thread_windows`, `usage.hand_back_classes` or `usage.betas`: those were added without a bump because they are additive and no existing field changed meaning, so branch on key presence, not on the version — at `4`, `tool_calls[].is_error` means the tool **threw or returned `{ok: false}`**, with one exception: the no-project answer (`reason: "no_project"`) returns `{ok: false}` and is deliberately **not** marked, because the user simply is not in a research project. Ask "did this call land?" with `did_not_land` in `harness/skill_invocation.py`, never with a bare `is_error` gate — a bare gate counts a write that never happened, silently. At `3` it meant only *threw*, so a returned failure read as a success. The two are indistinguishable from an entry, which is why the counter moved; see `result.py`'s history block. `2` is the same shape without `tool_calls[].is_error` — **except for `2` logs written after main `4541a4c5`, which have it** (the join shipped at main `4541a4c5` without a bump; `3` is what makes the distinction readable, and §7.5 "Historical runs" has the table). Where the key is absent an **errored** tool call reads as a successful invocation to every guardrail detector, so **`compliance` and the §7 shadow violation counts are not comparable across that boundary** — `outcome` is, since it is the verdict and those arms never touched it. `1` additionally has a head-truncated `response_summary` — **branch on this before diffing `response_summary` across two runs** (§15, "Evidence to read, in order", step 4). Absent on logs predating the compliance/correctness axis split. Not bumped for `narration`: a reader tells a narration-era log from an older one by whether the `narration` key is present, so that change needs no version branch. Not bumped for `tool_calls[].elapsed_s` / `result_elapsed_s` either (§8.1.1): a `9` log may or may not carry them, so branch on key presence. |

Committed run logs are never rewritten, so readers of historical data must go
through `e2e.result.axes_from_runlog`, which resolves all four shapes the
corpus contains. Pre-detector runs (see §7.5) resolve to
`compliance: not_checked` — an unknown, which is **never** counted as clean.

`e2e-corpus` (at the `old-server` tag) prints the three axes, plus violation counts and
concentration, across recent committed runs — the last 14 days by default,
`SINCE=all` for the whole corpus. It names the window and the sample size in
its own output, so a windowed number is never mistaken for a whole-corpus one.
See §9.

### 7.3 Variance and Calibration

Single run per test. Pass rates will jitter run-to-run from LLM
non-determinism; do not over-interpret small deltas in aggregate
trends.

Two variance sources hide behind that sentence. The **agent run** is the
dominant one — long-horizon research against live FamilySearch, different
every time. The **judge** contributes separately, and is the one we can
actually measure, because `calibrate_judge` replays fixed recorded inputs
(the committed `final-tree` / `final-research` siblings), so anything that
moves between two sweeps is the judge alone.

**Measured judge noise floor** — 2026-07-16, 41 annotations / 107 findings,
`claude-opus-4-8`, two back-to-back sweeps over identical inputs:

| | Sweep A | Sweep B |
|---|---|---|
| Per-finding agreement (gating) | 86% (92/107) | 85% (91/107) |
| Proof-quality (advisory) | 62% (21/34) | 68% (23/34) |
| Verdict | MEETS | MEETS |

Two findings out of 107 changed judge label, both borderline `true`/`partial`
calls. Practical reading: **treat per-finding agreement deltas of ≲2 points as
noise**, and treat the advisory proof-quality axis as noisy enough (6 points
across two sweeps at n=34, where one finding is worth ~3) that only large
moves carry signal. The gate holds 5–6 points of margin over the ≥80% target,
so this jitter does not threaten the verdict. Caveat: two sweeps give a point
estimate of the noise, not a bound — re-measure before trusting a small delta
to justify a decision.

**The e2e judge is deliberately not temperature-pinned, and cannot be.**
Sampling parameters are removed on the Opus 4.7/4.8 family: sending
`temperature` returns a 400 (`` `temperature` is deprecated for this model ``).
Pinning would mean freezing this judge on a 4.5/4.6-era model, and the
measurement above is why that trade isn't worth taking — 1 point of judge
self-inconsistency sits an order of magnitude below the ~20 points of human
inter-rater disagreement the ≥80% target is itself set to approximate
(`calibrate_judge.py::PER_FINDING_TARGET`), and it lands on exactly the
borderline calls where humans disagree with each other too. The *unit* judge is
pinned (`harness/judge.py::JUDGE_TEMPERATURE`); its model still accepts the
parameter.

Before the suite grows beyond the first fixture, sanity-check the
judge prompt against the first run trace: if the judge's verdict
diverges from what eyeballing `narration` + `tool_calls` would say, fix
the prompt before adding more tests.

### 7.4 Judge calibration

The verdict on every run comes from one judge call. Before trusting those
verdicts, establish how often the judge agrees with a human — **offline and
cheaply**, separately from running e2e tests (this loop runs only when the judge
prompt or model changes, not per run).

A human grade is a per-run annotation committed **beside the run log it grades**,
`eval/runlogs/e2e/<slug>/run-<ts>.ann.json`:

```json
{
  "annotator": "alice",
  "per_finding": { "f1": "true", "f2": "partial" },
  "proof_quality_score": 2,
  "notes": { "f2": "right burial place, year-only date — date-precision call." }
}
```

A prototype run has no run log; its grade sits beside the `run-<ts>.final-*` files
copied from its export (`/grade-e2e-run`, "Grading a prototype run").

| Field | Required | Notes |
|-------|----------|-------|
| `per_finding` | yes | `true` / `partial` / `false` per fixture finding id — the recall gate. For an `avoid` finding, `true` = correctly avoided (§3.4.1). |
| `proof_quality_score` | no | Advisory axis: `1` / `2` / `3` / `null`. `null` or absent is still a *complete* grade. |
| `notes` | no | Sparse `{finding_id: text}` map, surfaced on that finding's disagreement line. |
| `annotator` | no | Provenance; git blame on the committed file is the fallback. |
| `findings_hash` | no | sha256 of the normalized `expected-findings.json` this grade was produced against, so a later edit to a finding's body cannot silently invalidate the grade while its id stays put. Written by `/grade-e2e-run`'s stamp step, never by hand. Absent on annotations graded before the check — those are included and graded, but reported unverifiable. |
| `blind_bundle_digest` | no | sha256 of the normalized content of the 4 files the blind grader reads (`expected-findings.json`, `fixture.json`, `final-tree.gedcomx.json`, `final-research.json`), stamped by `/grade-e2e-run`'s step 7, never by hand. Absent on annotations graded before the check — those are included and graded, but reported unverifiable. Covers the full grading surface: `findings_hash` catches edits to expected-findings only; this catches edits to any of the four, except `fixture.json`'s top-level `hint`, which it ignores (§3.6.2). |

There is **no `verdict` field** — the per-run verdict is derived from `per_finding`
+ the findings' `required` flags by the §7.2 rule.

Four integrity rules make the agreement number trustworthy:

- **Never auto-created.** A run does not emit an annotation; a human grades it
  with the `/grade-e2e-run` skill (which reads the fixture + the two `final-*`
  siblings, writes the `.ann.json`, and self-checks it before commit).
- **Graded blind.** The grade flow reads the fixture and the run's two `final-*`
  siblings, **never `run-<ts>.json`** (where the judge's own labels live), so the
  human label is independent of the judge under test. Blindness is a property of
  the whole path from run to grade, not just of which files the grader opens:
  the same person usually runs the fixture and then grades it, so **the console
  must not print the grade either**. `run_e2e.py` reports `stop_reason`, the
  compliance axis, a `[blocked context call] N` count when that array is
  non-empty, and — when the judge reached no conclusion at all — a
  `no grade:` line saying which cause it was, and stops there; `verdict`,
  `outcome` and `proof_quality` are deferred to `/interpret-e2e-result`, which
  is itself blind to them.

  The count line and the `no grade:` line are both on the harness-fact side of
  this rule, not exceptions to it. A denied tool call is a thing the harness
  refused, not a judgement about the research, and it moves no gate —
  `compliance` is derived from `guardrail_bypass_violations` alone.

  It distinguishes a judge that raised (quoting the judge's own error
  text)
  from an agent that produced no final tree, from a host that slept past the
  inactivity cap (`host_slept`, whose tree is intact), from `--skip-judge`; none
  of those is a genealogical conclusion, and the presence of an error says nothing about
  what the agent recovered. It exists because the previous single fixed string
  printed the same words for all three, directly beneath
  `stop_reason: completed`, so a judge crash read as "this run succeeded and
  produced nothing" — indistinguishable, in a batch, from runs that genuinely
  failed. **Gradedness is a separate axis from committability**: after a judge
  crash becomes committable, a run can be ungraded *and* worth committing for
  re-grading, so the two are reported on their own lines.

  > **Caveat on annotations collected before this change merged.** The roll-up has
  > printed verdict-bearing output since the harness's first commit
  > (`git show d371694a:eval/harness/e2e/report.py`). On 2026-07-31, the
  > separation of compliance from verdict removed the per-run verdict print
  > but left the end-of-suite roll-up intact — recall summary, overall gate,
  > and by-tag breakdowns all restated the verdict. Blind-grading enforcement —
  > the change this section describes — is what removes those lines, so the
  > cut-off is the date **it merges**, not any earlier one: the roll-up kept
  > printing verdicts until then, and annotations kept arriving meanwhile. Any
  > `.ann.json` committed before that merge was drawn with some form of the
  > verdict on screen.
  > `calibrate_judge` does not exclude these rows; the bias is accepted and
  > ages out as new blind annotations replace them.
  >
  > **Residual leak: the exit code.** `run_e2e.py` still exits non-zero
  > when the gate fails (fail/skipped/ungraded) and zero when it
  > passes (pass/partial). Since the §8 demotion `outcome` IS the verdict, so
  > unconditionally — not only with compliance clean — the exit code leaks
  > the verdict in both directions. The exit code is retained because a
  > batch shell loop has no other signal for failure. This is a known,
  > accepted residual — not a bug to fix.
- **Bundle-provenance stamped.** `/grade-e2e-run`'s step 7 stamps
  `blind_bundle_digest` — a sha256 over the normalized content of the 4 files
  the blind grader reads (`expected-findings.json`, `fixture.json`,
  `final-tree.gedcomx.json`, `final-research.json`). `fixture.json` is hashed
  without its top-level `hint`: that is adjudication metadata, not
  grading input, and a grade made before it existed cannot have been influenced
  by it, so backfilling it leaves the stamp valid. The loader checks
  this digest: a present stamp that no longer matches is a hard error
  (re-grade or delete); an absent stamp is grandfathered (included but reported
  unverifiable). This is the wider counterpart to `findings_hash`, which covers
  only `expected-findings.json`. A stamp is optional: an unstamped annotation,
  new or old, is accepted and only counted as unverifiable.
- **Incomplete never counts.** Any `null` `per_finding` value marks the grade
  unfinished; it is warned about and skipped.

The presence of a *complete* annotation is the selection — there is no separate
calibration-case directory. `calibrate_judge` discovers every
`runlogs/e2e/**/run-*.ann.json`, re-runs the judge against each graded run, and
reports **per-finding agreement (the ≥80% gate)**, proof-quality agreement
(advisory), and a per-slug breakdown. A drifted annotation is a hard error:
re-grade or delete it. Drift takes two forms, both caught. **Id/key drift** — its
`per_finding` keys no longer match the fixture's finding ids (a finding was added,
removed, or renamed). **Content drift** — a finding body was amended while its id
stayed the same, so the keys still match but the labels were produced against a
requirement that no longer exists; this is caught by a `findings_hash` stamped
into the annotation at grade time and re-checked by the loader, which hard-errors
on mismatch with the same remedy. A grade whose
**fixture was retired** is the same hard error with the same
remedy: delete the `.ann.json`. Do not re-slug it onto a successor fixture — a
split changes the researcher question and the starting tree, so the run was
never executed against the fixture it would then be graded under — and leave
the run log itself; the corpus readers still count it. Grading is
**same-PR**: every committed run is graded in the PR that commits it (all
gradeable runs — pass/partial/fail — are committed; §8), enforced by the blocking
`check-e2e-fixtures`
grading gate (§14). Contributors run only `/grade-e2e-run`; the **maintainer**
runs `uv run python -m e2e.calibrate_judge` periodically (`--dry-run` lints
without API calls) — contributors never do.

**Why `findings_hash` covers the whole file, normalized.** The stamp is a sha256
over the entire `expected-findings.json`, normalized (parsed then re-emitted with
sorted object keys and stable formatting before hashing), so a whitespace reformat
or object-key reorder does not fire but any content edit does. Reordering the
`findings` array counts as a change (array order is preserved) — an accepted cost
of hashing the whole file, cleared by a re-grade. It is computed by one shared function
that both the grader's stamp step and the loader call, so the two cannot disagree
on whitespace or non-ASCII encoding — a corpus full of em-dashes and accented
names would otherwise make every fresh stamp fail the check it exists to satisfy.
Two narrower designs were rejected. Hashing only the graded fields (id, type,
description, details, required, polarity — excluding `supporting_sources`) was
rejected because the judge is handed the *entire* findings object, so an edit
confined to `supporting_sources` changes the question it answers, and the narrower
rule would leave that silent — the same invalidation this check exists to close. A
per-finding digest map was rejected as worth only a handful more usable labels
across the committed corpus, at a larger annotation.

Annotations graded before the check carry no `findings_hash`. They are
**grandfathered** — included and graded, but reported as unverifiable rather than
errored, and never stamped retroactively (a retroactive stamp would certify
exactly the drift the check exists to catch). They age out as re-grades replace
them, the same way the pre-blind-grading annotations above do. The accepted cost
is that a citation-only fixture edit invalidates every grade for that slug; the
remedy is always a re-grade or a delete, never a re-stamp.

**Collecting grades before the judge is calibrated is the intended bootstrap.**
You do not need a calibrated judge to start grading; the grades are what makes
calibration possible. Contributors run and grade from day one.

### Reading the calibration output

The headline percentage is the least useful number in it.

- **The disagreements are the signal.** A *systematic* miss — the judge always
  under-calling a date-variation match, say — is a judge-prompt fix. A scatter
  of one-off disagreements is noise. `calibrate_judge` lists every disagreement
  with its annotator note; read those before the aggregate.
- **Per-finding agreement is the gate; per-run verdict agreement is computed but
  deliberately not printed.** Per-run verdicts are dominated by easy passes, and
  the verdict is derived from `per_finding` (§7.2) rather than independently
  authored, so agreeing on it proves little.
- **Trust the proof-quality axis only once the set holds hard proof cases** — a
  genuinely strong proof, a single-source over-claim, a missing conflict
  resolution. Until then it is the noisier axis and does not gate.
- **Watch the per-slug breakdown for one fixture dominating the number.** If a
  single slug starts carrying the aggregate, that is the trigger to switch to a
  per-slug macro-average.

---

### 7.5 Compliance axis (the GPS guardrail check)

The judge grades the research **product**. It cannot see whether the agent
followed the **process** — and an agent that writes a conclusion without ever
invoking `person-evidence`, `conflict-resolution`, `proof-conclusion` or
`research-exhaustiveness` has skipped the doctrine those skills exist to
enforce, however good the answer looks. The unit harness has always failed a
positive test whose skill was never invoked; this is the e2e equivalent.

After the agent stops, the harness runs a deterministic, **non-windowed**
check over the final project state and the run's tool-call log
(`e2e.orchestrator.check_guardrail_compliance`, implemented in
`harness/skill_invocation.py`):

1. **`find_effects_without_invocation`** — a guardrail skill's documented
   effect is present in `research.json` or `tree.gedcomx.json` (a
   `proof_summaries` entry, `person_evidence` link, resolved `conflicts`
   entry, `search_stop.stopped_because`, or a tree write one of them
   owns) with no successful invocation of it anywhere in the run. Either
   route counts: a `Skill` call naming the skill, or a typed `Agent`/`Task`
   spawn whose `subagent_type`, plugin namespace stripped, names it (the
   direct spawn of a paired agent is the sanctioned in-loop route;
   the guardrail-enforcement spec, §2). An untyped or errored spawn credits
   nothing. The message reads `'<arm>' was never successfully invoked in this
   run (no Skill call and no typed Agent/Task spawn of that name)` for every
   arm.
Any violation sets `compliance: fail`. Since the §8 detectors were demoted
it does not move `outcome`, which is the `verdict`. The
check is **not** vacuous on a treeless run — its exhaustiveness arm
reads only `research.json` — so every run the
harness performs gets a real compliance result.

**A second check, that a brand-new person's `person_evidence` link was scored
by `same_person`, was retired at `harness_schema_version` 9.** `research_append`
refuses an unscored link to a reachable record persona at write time
(the guardrail-enforcement spec, §4), and the cases the harness still raised were
the ones the writer allows on purpose: a person minted from the very record the
link cites. Runs before 9 store its message (`tree person '<id>' is new this run
and has a person_evidence link, but 'same_person' was never called …`), which
`e2e-corpus` (at the `old-server` tag) files under `same_person (retired at v9)`.

**A further check runs in shadow mode only: citation-string
nulling.** `find_citation_nulling_in_conclusions` (in
`harness/skill_invocation.py`) reads the final `research.json` and flags a
source that **backs a written conclusion** — i.e. one a `proof_summaries`
entry's `supporting_assertion_ids` reference, via `assertion.source_id →
sources[].id` — whose ESM `citation` string is null or empty. This is the
provenance-nulling half the engine's write-seam guard deliberately does **not**
cover: a null *source-ref* on authored tree content is already unrepresentable
(the mandatory-ref golden in `materialize-facts.test.ts` / `tree-edit.test.ts`),
but the citation *string* is explicitly out of scope there
(`tree-materialization-spec.md`, "The ESM citation string is out of scope
here"), and neither check above reads it. It is the cruz "11/14
citation-less tree sources" / birkeland "F1/F2 citation-less conclusion facts"
class from the record-extraction consolidation closing report's §4, invisible to
the judge.

Unlike the two hard checks, this one **logs to
`guardrail_shadow_violations` and never touches `compliance`/`outcome`** — the
repository's shadow → measure → graduate posture. **Not** the same as §7's recency check, which shares the
posture but not the prospects: its measure step has no instrument, so it is
shadow permanently rather than pending — the guardrail-enforcement spec, §7,
"What the success gate can and cannot see." The gate on a `proof_summaries` entry is
deliberate: tree citations are populated by `proof-conclusion` at *upload*
time, so a run that legitimately stops before upload has empty citations by
design — scoping to sources of an actual written conclusion is what keeps a
future hard version from false-positiving on honest partial runs. Its entries
carry `kind: "citation_nulling"` so `guardrail_shadow_report` counts them in
their own bucket (`e2e-guardrail-shadow` (at the `old-server` tag)).

**That fire rate has now been read, and the answer is zero: it does not
graduate.** Across 159 committed runs the research-side arm flags nothing, and a
replay over every committed `final-research.json` reaches 1,884 concluded
sources with a citation on all of them. Zero is not a licence — per
the guardrail-enforcement spec, "zero is not 'low enough', it is nobody has seen
this detector fire." The arm stays in shadow as a **regression pin**: the zero
is a real invariant — a conclusion's citations are populated whenever a
conclusion exists — and this is what would catch it breaking.

**The failure class it was built for lives on the other side of the seam, and a
companion check measures it there.** `find_citation_nulling_in_tree_sources` reads
the final `tree.gedcomx.json` and flags a `sources[]` entry with a null or empty
`citation` that an *uploaded* conclusion rests on. Its gate is both clauses of
one sentence in `old-server:packages/engine/plugin/agents/proof-conclusion.md` step 3 — the
run wrote a `proof_summaries` entry, **and** the source is referenced by a
`primary` fact or a relationship, i.e. by content that actually uploads. The
second clause is load-bearing: the working tree carries every sourced evidence
fact `person-evidence` materialized at link time, and those are citation-less by
design until a conclusion promotes them. Entries carry
`kind: "tree_citation_nulling"` for their own bucket, kept separate from the
research-side arm because the pair is the finding — **0 there against 111 of 171
referenced sources here, across 50 of the same 159 runs**. This one is shadow
too, and deliberately not graduated: part of that 111 is
legitimately-not-yet-uploaded evidence only a genealogist can price.

**A fifth check reports here, and is enforced at the writer tool: a conclusion
relies on a resolved conflict that was never persisted.**
`find_unpersisted_conflict_resolutions` (in `harness/skill_invocation.py`) reads
the final `research.json` and, for each written `proof_summaries` conclusion,
flags a question whose `search_stop.stop_criteria.conflict_resolution`
asserts a resolution (positive resolution language, not merely the absence of "no
conflict" wording — a required field that is always populated would otherwise
default to firing) while `conflicts[]` holds no record of it: the array is empty,
or it does not hold the `c_` id the stop-criterion names. A settled (`resolved`
or `moot`) conflict cited on the summary or blocking the question also backs it.
The check asks whether the conflict was **persisted**, not whether it was
resolved: a recorded but open conflict does not fire, because `proof-conclusion`
is told to write a `not_proved` summary in exactly that state. The alpha-tester
case is the empty-array shape: the viewer's Conflicts section stayed blank
because nothing structured was persisted. Gated on a written conclusion, so an
honest partial run does not fire.

It **graduated on 2026-09-28**: `research_append` now refuses the
`proof_summaries` write itself (`unpersistedConflictResolutionInvariants`,
the guardrail-enforcement spec, §5), and in the e2e harness the detector stays
as the document-plane reading. It logs to `guardrail_shadow_violations` and never
touches `compliance`/`outcome`; its entries carry `kind: "conflict_unpersisted"`
and a `proof_summary_id` for their own bucket (`e2e-guardrail-shadow` (at the `old-server` tag)). The
two planes share one labelled case file,
`packages/engine/mcp-server/tests/guard-cases/unpersisted-conflict-resolution.json`,
and must agree on every case in it. A live run now hits the refusal before the
summary lands, so a stored entry from a run after the graduation means one of
two things: a document the writer tool never checked, or the one ordering the
refusal cannot see — a resolution claim written to the question after the
summary.

**A sixth check runs in shadow mode only: a tree write was refused for
unjustified warnings and the agent gave up.** `find_relationship_writes_without_warnings_check`
(in `harness/skill_invocation.py`) flags a run in which one of the four tree
writers — `tree_edit`, `tree_correct`, `merge_tree_persons`, `materialize_facts`
— returned `{ ok: false, reason: "unjustified_warnings" }` and no later writer
call landed to resolve it. It keys on those tools across all server spellings.
Like the citation-nulling check it **logs to `guardrail_shadow_violations` and
never touches `compliance`/`outcome`**; its entries carry
`kind: "unresolved_warning_refusal"` for its own bucket
(`e2e-guardrail-shadow` (at the `old-server` tag)). Entries stored before the retarget carry the old
`"warnings_unchecked"`, and the report reads both.

**Retargeted when the gate moved to the write boundary, and the name is now
historical.** It originally
asked whether `person_warnings` was called after a parentage write, because the
obligation lived in prose and two runs of the same fixture diverged only on
whether the write was delegated to `proof-conclusion` (which carried the step)
or inlined by the orchestrator (which did not). The writer tools now refuse
such a write outright,
so the prose step — and the question this check used to ask — went with it.

**It reads `tool_calls` and nothing else.** It takes `tree`/`starting_tree` for
the call sites and the record shape, but gates on neither, and this is
load-bearing rather than incidental: a refused write never lands, so the runs
it hunts leave no new relationship behind. The retarget first shipped with the
old tree gate still in front of it, which made it fire only when an unrelated
edge happened to land, and never at all for a refusal on a fact write. For the
same reason `missing_for_warnings` no longer skips a run for a missing tree.

**Promotion is gated on reading this fire rate across the corpus first**; not
decided here. Read the rate only from runs recorded after the retarget — every
earlier run was graded by the `person_warnings` question and is not comparable.

**This numbered list stopped at six and the check set did not.** The ordinals
are filing order, not a census: the tree-side citation arm is written up above
without one, and tree-encoding and tree-fact/assertion agreement ship with their
own `kind` and their own bucket and no block here at all. The roster is the
shadow-to-graduate table in the guardrail-enforcement spec, which
carries a row per check; when you add a kind, add the row, because this section
is not where a reader will find it.

**Historical runs.** These checks landed 2026-07-27; runs before that were
never subject to them, and two runs from the days after predate later
additions to the check set. `axes_from_runlog` reports all of them
`not_checked` rather than `pass`, distinguishing pre-detector code by the
presence of the `guardrail_shadow_violations` key (the two shipped in the same
commit). **Retroactively scoring the corpus is not currently possible in a way
worth trusting**, and `not_checked` is the honest label rather than a placeholder
for work in progress: a replay only means something if the checks are pinned to
the version each run actually executed, and nothing records that version per run.
Recording it is the prerequisite for any corpus-wide compliance number.

**The same_person arm got LOOSER twice, and is now gone.** Its
persona-reachability narrowing, then its retirement at version 9, each let a
run's stored violation count exceed what today's detectors recompute from the
same trace — the opposite direction from the `is_error` join below, and the
correct reading rather than a bug. `e2e-corpus` (at the `old-server` tag) names every such
run in its `regressed` list.

**`compliance` is not comparable across the `is_error` join.** (`outcome` no
longer moves with it: since the §8 demotion the gate is the `verdict`, which the
join does not touch.)
Before it, `tool_calls[]` carried no `is_error` key, so the
`entry.get("is_error") is True` gates in `skill_invocation.py` never fired and an
**errored** tool call counted as a successful invocation. After it, both hard
arms of the time got strictly stricter: a failed `Skill` call no longer populates
`find_effects_without_invocation`'s `invoked` set, and an errored `same_person`
no longer entered the since-retired same_person arm's `scored_ids`. Both
fed `guardrail_bypass_violations`, so a run that reported `compliance: pass`
before the join can report `fail` after it **from an identical trace**. That is
the correct reading — an errored call was never a successful invocation — so a
compliance delta across the boundary is not a regression signal.

**The boundary is a commit, not cleanly a version — check both.** The join
shipped at main `4541a4c5` with `harness_schema_version` left at `2`,
on the argument that adding a key is additive. It is not, for a reader: `2` now
means *no `is_error`* before `4541a4c5` and *`is_error` present* after it, which
is exactly the keeps-its-name-while-its-meaning-changes case the counter exists
for. `3` closes that. So:

| Log reads | Has `is_error`? | What `is_error: false` means |
|---|---|---|
| `4` | yes — unambiguous | did not throw **and** did not return `{ok: false}` — except the no-project answer (`reason: "no_project"`), which returns `{ok: false}` and reads false here on purpose |
| `3` | yes — unambiguous | did not throw; a **returned** `{ok: false}` still reads false here |
| `2`, committed after `4541a4c5` | yes — **date it against that commit; the payload cannot tell you** | as `3` |
| `2` before `4541a4c5`, `1`, or absent | no | — |

**The `3` → `4` boundary moves far more than the `2` → `3` one.** Widening
`is_error` to cover returned failures makes ~657 previously-invisible calls
visible across the measured corpus — three orders of magnitude more than the ~1
entry above — so the argument below for not splitting the corpus by version rests
on the `2` → `3` figure and does **not** carry to this boundary.

Zero logs sit in that ambiguous row today — the 555 committed runs are
`{absent: 551, 1: 4}`, and none carries `is_error` — but the window is open
until this bump lands, so a run made in it would.

`"is_error" in entry` does not rescue a reader either way: an entry whose
`ToolResultBlock` never arrived (any aborted or wall-clock-capped run) carries no
key at all, at `3` exactly as at `2`.

**Measured blast radius, so nobody over-corrects for this.** Replaying the
committed corpus at the time this was taken: 164 of 23,056 `tool_calls` entries
carry an error-shaped result, across 66 of the 145 runs — but **none is a `same_person`,
`research_append`, or `extraction_append`**. They are `record_search` (68),
`external_links_search` (24), `fulltext_search` (20), `Glob`, `Grep`, `Bash` —
tools no gate keys on, which the detectors already skipped via `owning_skills`
returning empty. Entries any of the five gates would actually shed: **one
errored `Skill` and one errored `tree_edit`, corpus-wide.** So the caveat above
is a correctness statement, not a warning of a large shift: measured movement is
~1 entry in 555 runs. `is_error` *was* also blind to a writer tool that returns
`{ok:false}` without throwing, until dispatch began marking those as errors; it
remains blind to a skill that launches and then fails
(the guardrail-enforcement spec, §7), which is why the shift is this small. Runs
recorded before that change carry the old classification, and are
`HARNESS_SCHEMA_VERSION` 3 — the structural tell for it.

**`e2e/guardrail_shadow_report.py` deliberately does not split its corpus by
version.** With the delta measured at ~1 entry, a v-split would add a column
that always reads zero. Returned-but-not-thrown writer failures are now visible
in `is_error`, so that delta will grow as version-4 runs accumulate —
re-measure before relying on the ~1-entry figure above, and revisit the v-split
then, or if the corpus accumulates errored `same_person`/`Skill` calls. Window
calibration is not a pending task at all — see the guardrail-enforcement spec,
§7, "What the success gate can and cannot see."

Design rationale, the shadow-mode sibling check, and the production layers these
three sit alongside: the guardrail-enforcement spec (§8 for these
checks, §7 for the shadow-mode window).

## 8. Result Artifacts

Per run, under `eval/runlogs/e2e/<test-id>/`:

| File | Content |
|------|---------|
| `run-<timestamp>.json` | Structured result — **field table below.** |
| `run-<timestamp>.final-tree.gedcomx.json` | The agent's final tree (input to the judge) |
| `run-<timestamp>.final-research.json` | The agent's final `research.json` |
| `run-<timestamp>.ann.json` | *Optional.* A human's calibration grade of this run — present only when someone grades it, never auto-emitted (see §7.4) |
| `reports/run-<timestamp>.txt` | *Gitignored, regenerable.* A plain-text reading of the run log — the main researcher's tokens, cost and busiest moment, every helper launch with its cost, time, busiest moment and squeezes, each MCP answer that reached an agent only as Claude Code's "too large, saved to file" notice (omitted when none), and a closing summary (`e2e/run_report.py`). Helper time is `subagents[].duration_seconds`, else the `duration_ms` in that helper's Agent-call trailer (joined on `agentId`; gone once the 14-day strip drops `response_summary`). Written after every `run-` run (never a `scratch_` one); `e2e-report` (at the `old-server` tag) backfills; only the newest five per fixture are kept. **Carries no verdict, recall or per-finding result until the run's `.ann.json` exists** (§7.4 — it sits in the folder the blind grader works from); `e2e-report` (at the `old-server` tag) re-renders it once graded. |
| `comparison/NN_comparison.txt` | *Gitignored.* Two runs side by side — `e2e-compare` (at the `old-server` tag) (the two newest) or `BEFORE=`/`AFTER=`; numbered upward, newest five kept. Names whether the plugin skills + agents (`skills_hash`) and the recorded run settings differ. Verdict and recall only when **both** runs are graded (§7.4). |

### 8.1 `run-<timestamp>.json` fields

One row per field. This was a single 4,136-character table cell until 2026-08-05;
it led every doc-churn measurement in the repo because adding one field meant
editing one unreadable line, and it had already accreted a duplicated clause.

| Field | Meaning |
|---|---|
| `verdict` | The judge's **genealogical** conclusion. See §7.2.1. |
| `compliance` | Whether the GPS guardrail skills actually ran. §7.5. |
| `guardrail_bypass_violations` | The specific bypasses, when `compliance` is `fail`. |
| `outcome` | **The gate** — the `verdict`. It was `fail` when compliance failed until the §8 detectors were demoted (2026-09-25). |
| `harness_schema_version` | Which shape this log is. Branch on it; see §7.2.1. |
| `stop_reason` | Why the run ended. §6.5. |
| `judge_output` | `per_finding`, `recall_required`, `recall_total`, `rationale`. Empty when the judge was skipped. |
| `tool_calls[]` | Every tool call attempted — not just `mcp__`-prefixed. Each entry `{ tool, args, response_summary, thread, elapsed_s, result_elapsed_s, result_chars, is_error, agent_id, agent_type }`. Main-stream entries are in chronological order; a **background** subagent's calls are appended after them from its transcript, so the array is **not** chronological across agents. See 8.1.1. |
| `blocked_tree_reads[]` | Attempts the PreToolUse hook denied, each `{ tool, args, blocked_by }` with `blocked_by` ∈ `tree` / `fixture` / `shell` / `path`; the `shell` and `path` entries (the §6.1 opt-in filesystem denials) also carry `reason`, and `path` entries the resolved `path`. The *structured* record of a denial — read `blocked_by` from here. §6.1. |
| `blocked_context_calls[]` | Calls the per-context policy refused: a `SUBAGENT_ONLY_TOOLS` tool (`image_read` and, since 2026-10-29, the shipped hook's `AGENT_ONLY_TOOLS` — §6.1.1; `extraction_append` was a member until indexed-record extraction moved to a main-thread call), **or** an owned-section `research_append` write (§6.1.2). `blocked_by` is `"context"` for both, so only `tool` discriminates which guard fired; every entry in the committed corpus is the latter. Same entry shape, `blocked_by: "context"`. Separate from `blocked_tree_reads[]` because it is denied by a different guard. §6.1.1, §6.1.2. |
| `narration[]` | The agent's prose between tool calls, each `{ tool_calls_before, kind, text }` — plus `thread` (`main` / `sub`) on `assistant` entries from `harness_schema_version` 8, since a subagent's own messages stream through the same branch. The nine `harness` / `blocked` append sites have no message in scope and carry no `thread`, so select on `kind == "assistant"` **and** `thread == "main"`, never on the absence of the key. `kind` in `assistant` / `blocked` / `harness`. `tool_calls_before` is a **count, not an index**: N means the entry sits between `tool_calls[N-1]` and `tool_calls[N]`, and 0 means before any tool call. |
| `usage` | Tokens, cost, duration. See 8.1.2 for the fallback shape. |
| `usage.per_turn` | **Step mode only** — one row per turn: `{index, step, wall_ms, sent, reply, duration_ms, duration_api_ms, num_turns, total_cost_usd}`. Written by `turn_loop.accumulate_usage`. The top-level quantities keep their whole-run meaning, so every existing reader works unchanged — but not all by summing: `total_cost_usd` and `duration_api_ms` are RUNNING totals the CLI already reports, so the latest turn's value is taken rather than the sum, which would multiply them (decided by the lead, 2026-10-26: a `ResultMessage` now arrives per TURN, and a plain assignment would have recorded only the last one and understated corpus spend quietly). `wall_ms` and `step` come from the turn rather than the `ResultMessage`. A turn that ran no step carries no `step`. Absent on every non-step run; `e2e-latency` (at the `old-server` tag) prints per-step p50/p90 wait and spend from it, in the order the run reached the steps, and says "no per-step data" rather than zeroes when it is absent. |
| `usage.wrap_up_after` | **Step mode only** — the step after which the simulated researcher answered `Wrap it up.` instead of `next_reply`'s choice (`--wrap-up-after`), exercising B2's link-then-conclude path. `null` on every other run. A run with this set is **not** comparable to a step run without it: it ends deliberately early, so its turn count, spend and per-step figures all describe a shorter run. |
| `usage_source` | `result_message` (the SDK's `ResultMessage` arrived — authoritative, except on a run with more than one query, where its tokens, turns and `duration_ms` cover the last query and its cost and `duration_api_ms` the last CLI process, §8.1.5) or `streamed_fallback` (it did not). **A many-turn step-mode run is flagged by this field's caveat.** The caveat is detected by `result_message_covers_last_query_only`, which counts `system:init` rows, and a step-mode run emits one per turn (every committed step-mode log at schema 8 or above has as many as it has `per_turn` rows, measured 2026-11-30), so the reports that skip flagged runs leave it out, and its `whole_run_usage` is null (§8.1.5). Its tokens, `num_turns` and `duration_ms` are not the last query's, though: `accumulate_usage` sums them over its turns at assembly (`usage.per_turn`), and on 22 of the 26 committed step runs that sum plus the subagents' tokens equals the CLI's own per-model ledger (`usage.model_usage`) apart from one small Haiku 5.5 call outside both (measured 2026-11-30). The exclusion stands for the price, not the sum: un-flagging would write `whole_run_cost_usd_estimated`, which `merge_whole_run_usage` prices at Sonnet 4.6 rates (`pricing.estimate_cost_usd`), 30x Haiku 5.5's. |
| `usage.message_usage` | Per-assistant-message context window, split by thread: `[thread, input, cache_read, cache_creation]`. See 8.1.4. |
| `usage.thread_windows` | Per-thread summary — `main: {peak_window_tokens, message_count}`, `sub: {message_count}`. See 8.1.4. |
| `usage.continue_nudges` | **Runs before step mode phase 2 only; absent since.** How many times the Stop hook vetoed a voluntary yield and told the agent to resume — every class, all with the same continue text (U17). The weak-signal reading belongs to `silent`, `step` and `false_completion` in `hand_back_classes`, not to this total. |
| `usage.hand_back_classes` | **Runs before step mode phase 2 only; absent since.** Per-class tally of how the agent handed back: `step` / `silent` / `false_completion`, plus `terminal_completed` / `terminal_mcp_unavailable` / `terminal_ok` for the three gate-False reasons that are **not** agent defects. Counts hand-backs **including the terminal one**, so a hook-terminated run carries one more than `continue_nudges` — but a run killed by a cap or an error never reaches the hook and records no terminal class at all, so this is not universally the larger number. `step` is the retired hand-back line, so 0 on runs since 2026-09-27. **`step_offer`** is the offer line itself ("Continue with <label>?"); it counts a run made without `--step-mode` that was vetoed at that line. `nudge_report.py` derives the classes it counts from `HAND_BACK_CLASSES`, which a unit test holds equal to what `classify_hand_back` can return, so a class added to the predicate cannot go uncounted. See the "Before phase 2" note in §6. |
| `wall_clock_seconds` | Active time: monotonic minus `counted_sleep_seconds` — §6 "Clocks". Alongside `real_clock_seconds`, `slept_seconds`, `counted_sleep_seconds` (sleep the heartbeat counted because monotonic did not leave it out, the Windows case), `judge_seconds`. |
| `resumes`, `session_id` | §6 "Stall-detect + resume". |
| `agent_model` | Effective parent model. |
| `subagent_model_override` | Non-null when `--agent-model` forced every staged subagent off its own `.md` pin. Null = each used its pin. |
| `effort_level` | Pinned via a project setting; default `high`. |
| `max_output_tokens` | Via `CLAUDE_CODE_MAX_OUTPUT_TOKENS`; null = CLI default. |
| `betas` | SDK betas the run requested (`--context-1m` → `["context-1m-2025-08-07"]`); `[]` when off. **A run with a non-empty `betas` is not comparable to the corpus** — a 1M window changes the compaction count and the cache-gap structure, which is what `e2e-compaction` and `e2e-cache-window` measure. Not one of the five reasoning-config fields below: it changes the context budget, not the reasoning. **Enforced:** `check_e2e_fixtures.py` rejects a PR-added-or-renamed run log under `eval/runlogs/e2e/` whose `betas` is non-empty. |
| `cli_version` | So a harness-vs-Cowork gap can be checked against a CLI-version delta. Read from the init message's `claude_code_version` (the key CLI 2.1.139 writes), falling back to `version` / `cli_version`; `null` on every run before that read was added. |
| `tool_search` | `true` (default) / `false` — what `--tool-search` / `--no-tool-search` asked for, sent to the CLI as `ENABLE_TOOL_SEARCH`. Absent on runs before the flag. **A run with this `false` is not comparable to the corpus:** every tool schema is loaded up front, so its first call's context, its cache figures and its ToolSearch count all move. `run_e2e.py` refuses `--no-tool-search` under the default run-log root, and the mid-run dead-server backstop (`tool_search_miss_streak`) is inert under it (no ToolSearch reply to count). **Enforced:** `check_e2e_fixtures.py` rejects a PR-added-or-renamed run log under `eval/runlogs/e2e/` whose `tool_search` or `tool_search_offered` is `false`. |
| `tool_search_offered` | Whether the FIRST init message's `tools` list included `ToolSearch`; `null` when that init carried no list. **Listed at init; blind to the per-model gate — `false` proves off, `true` does not prove on:** a model on the CLI's unsupported list (default `["haiku"]`) defers nothing yet is still offered ToolSearch. The only proof that tool search took effect is the size of the first `"main"` row of `message_usage`. |
| `person_evidence_guard` | Runs before `harness_schema_version` 9 only: `shadow` (default) or `deny`, the mode of the retired same_person hook. Under `deny` the blocked write never landed, so that run's same_person arm passed **vacuously**. |
| `deny_shell` | `true` / `false` (default) — whether `--deny-shell` refused `Bash` and `PowerShell` for the run (§6.1 filesystem denials). **A run with this on is not comparable to one without:** the agent had no shell, and every refused attempt sits in `blocked_tree_reads[]` as `blocked_by: "shell"`. |
| `deny_project_reads` | `true` / `false` (default) — whether `--deny-project-reads` refused `Read`/`Grep`/`Glob` of the project folder (§6.1 filesystem denials). **A run with this on is not comparable to one without:** its project reads were rerouted through the MCP tools, and every refused attempt sits in `blocked_tree_reads[]` as `blocked_by: "path"`. |
| `timeline[]` | Per-message `[elapsed_seconds, kind, tool_names, wall_ts, message_id]`, plus the `caps` used. Five columns since 2026-10-02; rows written before that are three wide and the earliest are two, so **index, never unpack**. `wall_ts` is ISO-8601 UTC with milliseconds (`2026-09-18T06:52:42.431Z`), matching byte-for-byte what a subagent transcript record and the copied `.session.jsonl` write, so lining a row up against either is a match rather than a conversion. It is derived as `run_started_wall + (now - run_started)` so column 0 keeps its monotonic clock, which cannot jump backwards over an NTP correction mid-run. `message_id` is the SDK's own id on an assistant row and `null` on every other kind. **Neither join target is committed** — the session transcript is gitignored and the subagent cache is ephemeral — so on a committed run log these two columns join to a locally held artifact or to nothing. The offsets are raw monotonic, so on Windows they include standby: compare them with `wall_clock_seconds + counted_sleep_seconds`, not `wall_clock_seconds` (§6 "Clocks"). |
| `subagents[]` | One summary per plugin subagent from the SDK's ephemeral cache: `agent_type`, `usage` (the four token fields, see §8.1.5), per-turn `stop_reason` / `output_tokens` / block shape, `runaway_thinking` (a turn that hit `max_tokens` on thinking alone with no tool call), `duration_seconds` (earliest to latest record timestamp in its transcript — earliest/latest, since `queued_command` attachments can step backwards; `null` with fewer than two; within 0.1 s of the CLI's own `duration_ms` on the 16 helpers measured), `peak_window_tokens` (the tallest single window the subagent read — `input` + `cache_read` + `cache_creation` of one message, the **max** over its messages, 0 when none carries usage), `compactions` (one `{trigger, pre_tokens, post_tokens}` per `system`/`compact_boundary` record in the subagent's own transcript; a missing or non-numeric figure is `null`, never 0; the **count** is the signal — `pre_tokens` saturates at the trigger like the peak does), `models` (the distinct model ids its messages ran on, first-seen order, `<synthetic>` excluded), `long_prompt_usage` (the four token totals of its messages that bill at a long-prompt multiple, `pricing.LONG_PROMPT`; all zeros when none did), and `tool_messages` (the bare tool names each assistant API message called, one list per message that called any, grouped by `message.id`, in order — calls in one list ran side by side in one round trip). The runlog stores no subagent transcript, so this is what makes a subagent freeze diagnosable from the committed log rather than only from `subagent_capture.py`'s local cache. **Read `subagent_capture_status` before concluding anything from an empty list.** |
| `subagent_capture_status` | Why `subagents[]` is empty, so `[]` stops meaning three distinct things. `captured` — at least one transcript summarized. `matched_no_transcripts` — the directory resolved but held no subagent transcript. **This is the ordinary "no subagent ran" value**: a session that started always leaves its own parent transcript in that directory, so the directory exists whether or not any subagent was dispatched. It also covers a transcript that is present but unusable. `no_cache_dir` — no candidate spelling of the cache directory exists at all; the cache was cleaned, or the run never reached the agent. `error` — the lookup itself failed; recorded, never raised, because capture must not cost a completed run its log. `unknown` — nobody recorded one; the default, and not a claim that capture succeeded. The field is absent altogether on runs logged before it existed. |
| `git_sha` | `git rev-parse HEAD` at run start, or `null` outside a checkout. The tree the run started from — check it out to reproduce. §8.1.3. |
| `skills_hash` | One sha256 over the sorted `{path: hash}` of every skill + agent **source** file the run stages. Ties the run to the prompt that produced it — and unlike `git_sha` catches an **uncommitted** SKILL.md edit. Does not move with `--agent-model` (read `subagent_model_override` alongside it). §8.1.3. |

Together the five reasoning-config fields (`agent_model` through `cli_version`; `betas` sits outside the set — see its row)
make an A/B across model × effort × output-budget self-describing from the log
alone. `deny_shell` and `deny_project_reads` are not reasoning knobs — they
record an enforcement posture — and are there so a run that had no shell, or no direct
project reads, is never compared against one that did. `tool_search` and
`tool_search_offered` sit outside the reasoning set too, like `betas`: they change
what the context carries, not the reasoning.

#### 8.1.1 `tool_calls[]` — the joined keys

`is_error`, `agent_id` and `agent_type` are joined when the call's
`ToolResultBlock` arrives, so an entry whose result never arrived — any aborted
or wall-clock-capped run — carries none of the three. `response_summary` is the
exception: the entry literal initializes it, so it is present-but-`null` there
rather than absent. At `harness_schema_version` 5 and above, the tool name
(`entry["tool"]`) is threaded into `_summarize_tool_response` so that per-key
exemptions (`_RUNLOG_EXEMPT_KEYS`) can bypass the per-string and backstop caps
for specific (tool, response_key) pairs — `image_transcribe`'s `transcription`
is the first exemption.

`thread` (`"main"` or `"sub"`, on runs from 2026-10-19 on) is set when the call
is streamed, from the SDK message's `parent_tool_use_id`, so unlike `agent_id` it
is present on an entry whose result never arrived. Backfilled entries (below) do
not carry it; read their `agent_id`.

`elapsed_s` and `result_elapsed_s` (on runs from 2026-12-01 on) are when the call
was streamed and when its result arrived, as `round(now - run_started, 1)`: the
same value as column 0 of that message's `timeline` row, so a call lines up with
its row by equality, and the row's missing arguments are on the entry. They are
stamped for a synchronous subagent's calls too (`thread: "sub"`).
`result_elapsed_s` is joined with the result, so an entry whose result never
arrived has `elapsed_s` only. Backfilled entries (below) carry neither; there is
no stream message to stamp them from. Older logs lack both, at the same
`harness_schema_version`, so read them by key presence.

**Background subagents are the one exception to that join.** A subagent spawned
in the background ("Async agent launched") runs in its own sub-session, so its
calls never reach the main message stream the keys above are joined from. They
are instead recovered at run end from the subagent's transcript
(`backfill_background_tool_calls`, the same `agent-<id>.jsonl`
`subagent_capture.collect_subagents` reads) and **appended after** the
main-stream entries — which is why the array is not chronological across agents
(§8 row). Their provenance differs: `agent_id` comes from the transcript
filename, `agent_type` from its `meta.json`, and `is_error` from the transcript's
own `tool_result` — so a backfilled entry carries `agent_id`/`agent_type` **even
when its result never arrived**, unlike the main-stream "result never came" case
above. Only agents the log announced as background (an `Agent`/`Task` result
reading "Async agent launched … agentId: `<id>`") are backfilled, so a
synchronous subagent is never backfilled, even when its stream entries carry no
`agent_id` — which they do not when its result never arrived or its call was
refused before the hook ran. These entries are **recorded, not
re-scored** — the guardrail and `same_person` scanners run before the backfill,
so a background subagent's calls land in `tool_calls` but were (and remain)
invisible to compliance grading.

A PreToolUse **deny** does reach this array: the denied call appears with the
deny reason as its `response_summary` and `is_error: true`. `blocked_tree_reads`
is the parallel structured record, not the only one — which is why an
`is_error: true` entry is not automatically an upstream failure (§15).

#### 8.1.5 `usage.whole_run_usage` — the main thread plus its subagents

`usage.usage` counts the **main thread only**. Subagent turns run in their own SDK
sub-session and never enter it, so until the fields below existed an agent's cost
could only be inferred as total-minus-main — a residual, not a measurement. One
published claim over this corpus turned out to be nothing but that gap restated,
and is retracted in the cost-latency plan's appendix A3.

Two sibling fields now carry the whole-run figure:

| field | what |
|---|---|
| `usage.whole_run_usage` | The four priced token fields, `usage.usage` plus the sum of every `subagents[].usage`. Carries exactly those four keys — the unsummable siblings (`server_tool_use`, `service_tier`, `cache_creation`, `iterations`) are dropped. |
| `usage.whole_run_cost_usd_estimated` | `pricing.estimate_cost_usd` over that block. **Corpus basis** — a flat Sonnet table with cache writes at the 1-hour rate. The production (5-minute) basis is about 8% lower. State the basis next to any figure lifted from it. Flat by design, so the committed corpus is never re-based; per-model figures are computed at report time from tokens and `models`, never persisted. |
| `usage.model_usage` | The SDK's own per-model ledger (`ResultMessage.model_usage`), helpers included, keyed by model id. Present only when the `ResultMessage` carried it — absent on every abort path, never null or `{}`. Like `usage.usage` it comes from the last `ResultMessage`, so on a multi-query run it covers the last query only, except on a step-mode run, where it is the CLI's running ledger for the whole session. Its `costUSD` is the CLI's own arithmetic (CLI 2.1.139 prices every cache write at the 5-minute rate and does not know every model), so it is a reconciliation source, not the price of record. |

**`usage.usage` is deliberately left alone.** It is what `corpus_report`'s spend
tally and the cost calibration read, so widening it in place would have moved every
historical comparison underneath them.

Both fields are `null`, never a plausible substitute, in four cases:

- **`usage_source` is `streamed_fallback`.** That path's `output_tokens` is a
  start-of-message snapshot, and since commit `76bc0655b` its accumulator already
  holds subagent messages that surfaced on the main stream — so adding subagent
  totals would double-count them on top of a field that is already wrong. Null
  follows the precedent §8.1.2 sets.
- **Any `subagents[]` entry carries no `usage` object.** Every run committed before
  this change is that shape. Do **not** fall back to summing `subagents[].turns[]`:
  those are one entry per content *block*, each repeating its message's totals, so
  the sum roughly doubles cache reads. Unknown is unknown.
- **No main-thread token block at all.**
- **The run had more than one query.** The SDK's `ResultMessage` reports `usage`,
  `num_turns` and `duration_ms` for the last query of a session, and a query starts
  at each `system:init` row in `usage.timeline`: a stall-resume starts one, so does each turn of a step-mode run, and so
  does a background subagent's `task_notification` followed by a fresh
  `system:init` (compaction emits `system:compact_boundary`, so a long run is still
  one query). On such a run `usage.usage`, `num_turns` and `duration_ms` describe
  the last query only, except on a step-mode run, where `accumulate_usage` sums them
  over its turns. `total_cost_usd` and `duration_api_ms` are per CLI process:
  they span the run when `resumes` is 0, and cover only the last process when it
  is not, because a stall-resume starts a new one. The test is
  `result_message_covers_last_query_only` in `e2e/result.py`. `e2e-latency` (at the `old-server` tag)
  (its whole-run summary and Markdown table), `e2e-cache-window` (at the `old-server` tag) and the cost
  calibration exclude these runs by name (`multi-query`), and `e2e-corpus` (at the `old-server` tag)
  says its `recorded` spend is a floor when a resumed run is in it.

A single-query run with no subagents, and one whose capture failed
(`subagent_capture_status` non-ok, which yields an empty list), both merge to
exactly `usage.usage`.

**Why `subagents[].usage` is counted per message, not per record.** Claude Code
writes one record per content block and every one repeats its message's usage, so
`subagent_usage` keys on `message["id"]` and lets the last write win — the same
rule `_accumulate_usage` already applies on the main thread, where the docstring
records a naive sum reporting 358,610 output tokens against a true 106,661.
`turns[]` stays one entry per record, because the runaway readers and
`max_output_tokens` need per-record shape.

`e2e-agent-spend` (at the `old-server` tag) reads these fields and reports spend per agent. It counts a
spawn with no `usage` object as uncovered rather than as zero, and prints no table
at all when nothing in the corpus is priced. It also reports, per agent, the models
seen, the max and median `peak_window_tokens`, and how many measured spawns
compacted; a spawn with no `peak_window_tokens` predates the field and is left out
of those columns, never counted as a 0 peak. The price column is per model
(`agent_spend_report.price_helper`, T1.11): a spawn recording exactly one model is
priced at that model's rate (`pricing.MODEL_RATES`, cache writes at the 1-hour
rate); a spawn recording no model predates the field and keeps the flat Sonnet
table, labelled; a spawn on a model the table does not know, or on more than one
model, is listed as unpriced with its reason — never as $0 and never at the Sonnet
rate. An agent that ran on more than one model gets a sub-row per model. A Haiku 5.5
request over 100,000 prompt tokens bills at 5x (`pricing.LONG_PROMPT`), a per-request
price no sum can carry, so a spawn adds that premium from `long_prompt_usage`; a spawn
captured before that field is unpriced when its `peak_window_tokens` passed the line.

#### 8.1.2 `usage` when the `ResultMessage` never arrived

Every abort path (wall-clock timeout, inactivity silence, no-progress stall) cuts
the stream before that message, which used to leave `usage` with no turns,
duration or tokens at all — blinding exactly the runs worth investigating. The
fallback reconstructs the block from the streamed assistant messages:

- token counts are **exact**, deduplicated by message id (the SDK re-emits one
  message per content block, each copy repeating that message's *cumulative*
  usage, so summing on arrival multiplies the totals);
- `duration_ms` comes from the monotonic clock;
- the distinct-message count is reported as `assistant_messages`;
- `num_turns`, `duration_api_ms` and `total_cost_usd` are **null** rather than
  synthesized — the SDK counts turns differently from distinct assistant
  messages, only it knows the API/local split, and a run spans several models so
  one price lookup would be wrong.

**Never compare a `streamed_fallback` cost against a clean run's.**

The abort-path cost is not lost, only kept out of `total_cost_usd`: a separate,
clearly-approximate `total_cost_usd_estimated` carries a flat-rate estimate over
the exact token counts (`e2e/pricing.py`), left `null` when a run recorded no
tokens at all. `total_cost_usd` itself stays null — the argument above stands, so
the authoritative field is never a guess. The estimate is a *different*, labelled
figure, published beside its measured accuracy (median estimated/recorded across
the runs carrying both; lead ruling 2026-08-10). Because a null-cost
run already committed carries no `total_cost_usd_estimated`, `e2e-corpus` (at the `old-server` tag)
estimates at **report** time (not only in this write-time fallback) — otherwise
every run committed before the field existed would stay at zero and the gap this
closes would reopen.

#### 8.1.3 `git_sha` / `skills_hash` — run provenance

These two fields exist because a graded run once landed alongside a
`search-records` SKILL.md edit and claimed to demonstrate it, yet nothing in the
committed artifact said which skill version had run — the reconstruction from the
transcript contradicted the claim. They make that claim checkable.

`skills_hash` is a **single digest**, not a per-file map and not a full snapshot.
The trade, measured when it was decided: a full snapshot (the unit-runlog form)
was 43% of every unit run log's bytes, storing prose nothing reads back — e2e
runs are not gated on activeness, so the content is never diffed. A per-file
`{path: hash}` map names *which* file changed but costs ~15.8 KB/run (≈6% of the
263 KB median e2e envelope) to answer what `git_sha` plus a re-hash already answer
whenever the tree was clean. So the identity, not the content, is what is stored.

It hashes **exactly what `build_workspace` stages** — every non-dot subdirectory
of the skills dir, recursively, plus the top-level agent `.md` files — and
nothing else. The fixture, `old-server:eval/tests/unit/**`, MCP fixtures, and the compiled
engine are deliberately out of scope: folding any of them in would flip the hash
on every record-hint-resolution PR and destroy the signal. (`__pycache__` and
dotfiles a `copytree` would carry are excluded as gitignored non-prompt noise.)
Implementation: `eval/harness/e2e/provenance.py`.

It hashes the **source** files, not the staged copies, so a `--agent-model` run
(which rewrites each staged agent's `model:` frontmatter — see
`_override_agent_model`) carries the same `skills_hash` as an unforced run of the
same tree. That override is recorded separately as `subagent_model_override`;
read the two together.

**Known limit, by design:** a hash proves *whether* two runs used the same
prompt; it can never tell you *what* changed. When the diff is needed, the git
SHA plus the hash reconstruct it from the repo in the common case where the tree
was clean. Like the absence of a `skills_invoked` field (§15), this is a chosen
boundary, not an oversight — and, like every provenance field here, it is
**evidence for a human reviewer, not a CI gate**: an e2e run is graded days after
the tree has moved, so a "committed hash matches working tree" check would red
every e2e PR.

Any **committable** run — verdict `pass`, `partial`, `fail`, or `ungraded` — is
committed under the `run-<timestamp>.*` names above. A graded run (`pass` /
`partial` / `fail`) must be graded (§7.4); a committed `fail` is deliberately
retained signal: a capability gap to retry later, exactly as a failing unit test
is committed. An `ungraded` run (the judge raised an exception — the tree exists
but was never graded) is also committed because the tree can be re-graded later.
Only a `skipped` run (the judge never ran — no tree to grade) is written with a
`scratch_<timestamp>.*` prefix that `.gitignore` keeps out of version control.
**A fourth category exists: a run that stops `mcp_unavailable` writes none of
the files above** — not even a `scratch_` one — because the genealogy tools
were absent and nothing it produced describes the fixture or the records (see
the retention rule under §6's `stop_reason` table). Fixture *validity* is a
separate axis
(§14): only a `pass` validates a fixture, so a committed `fail` does not count as
validation. The `.ann.json` is committed when a run is graded. To investigate
a regression — a test that previously passed and now fails
— diff the old and new `tool_calls` arrays: each entry's `response_summary`
captures the FS result inline, so collection-hit changes, hint-count shifts, or
record-visibility changes show up directly. (Note the one-time capture-format
change before diffing across it — see §15, "Evidence to read, in order", step 4.)

---

#### 8.1.4 `usage.message_usage` and `usage.thread_windows`

Written on **every** run — both the `result_message` and `streamed_fallback`
paths — from the same per-message accumulator the fallback block sums.

`message_usage` is one row per deduped assistant message,
`[thread, input, cache_read, cache_creation]`. The three token fields are the
**context window** that message was sent against: what the model had to read to
produce it. `thread_windows` summarises them per thread — `main` carries
`peak_window_tokens` (the **max** of that thread's windows, not the sum) and
`message_count`; `sub` carries `message_count` only.

Three things a reader has to know:

- **There is no output column, deliberately.** The stream reports per-message
  `output_tokens` as a message-*start* snapshot — 1–33 tokens on every message
  across the four runs this shape was recovered from, against a real
  main-thread emit of ~27,500 tokens a run. A per-message output figure
  measures nothing on either thread, so none is persisted.
- **`sub` carries no peak.** It would be computed over only those subagent
  messages that surface on the main SDK stream — measured at 150–250× below the
  real subagent totals captured in `subagents[].turns[]`. `sub.message_count`
  counts **subagent messages that reached the main stream**, not subagent turns:
  it exists to show the thread tag populated at all, not to size subagent work.
  A subagent's true peak is `subagents[].peak_window_tokens`, read from its own
  transcript.
- **The thread tag is exact.** It reads `AssistantMessage.parent_tool_use_id`:
  `None` on the main thread, the spawning Task's id on a subagent. Confirmed on
  a real run (`ogletree-children`, 2026-09-15): **95 main / 98 subagent
  messages**. A trivial one-subagent probe against the same CLI showed no tagged
  `AssistantMessage` at all and is a **false negative** — a subagent that
  answers in one turn does not produce enough stream traffic to surface one.
  Do not re-probe this with a toy task. This is *not* the
  `system:task_progress` adjacency heuristic in `e2e/cache_window.py` — that one
  exists because `cache_window` reads committed logs, which carry no message
  object to ask. **A zero `sub.message_count` means no subagent message reached
  the accumulator, never that no subagent ran.**

## 9. Roll-up Report

At the end of a `run_e2e.py` invocation the harness prints a console summary of
the run. Only **compliance** and **cost/duration** are shown — verdict-bearing
lines (recall summary, overall gate, by-tag breakdowns) are deliberately
omitted to preserve blind grading (§7.4):

```
  compliance: 0/1 clean — 1 guardrail bypass (isabel-carvajal-daughter)
  avg cost: $3.40 / run     avg wall-clock: 28 min / run
```

The compliance line is always printed — a silent compliance line puts us back
to one number meaning two things (§7.2.1). When a run resumed after a stall, a
note under the cost line says the figures are a floor: its cost covers the last
CLI process only (§8.1.5). Verdict-bearing totals (recall,
gate, by-tag) are available via `e2e-corpus` (at the `old-server` tag) (below), which reads
committed run logs and is not part of the grading path.

For totals **across** runs, use `e2e-corpus` (at the `old-server` tag)
(`corpus_report.py` (at the `old-server` tag)), which reads each committed run log in
the window through `axes_from_runlog` and reports all three axes, holding
`not_checked` compliance separate from clean, then the violation detail
beneath them.

Note what the sample below shows: `gate (outcome)` is identical to
`recall (genealogy)`, because since the §8 detectors were demoted the gate IS
the genealogical verdict. `compliance` is the axis that still moves on its own
— 20 of these 21 runs failed it — and it is reported rather than folded in:

```
$ make e2e-corpus
Window: runs on/after 2026-09-14 — 21 of 194 run(s), 173 older run(s) excluded. Pass --since all for the whole corpus.
21 committed run(s)
  recall (genealogy): 7 pass / 3 partial / 8 fail / 3 ungraded
  compliance:         1 pass / 20 fail
  gate (outcome):     7 pass / 3 partial / 8 fail / 3 ungraded
  violations:         106 across 21 decidable run(s)
    same_person (per person)            78
    proof-conclusion                    15
    exhaustiveness                       9
    person-evidence (no link)            2
    conflict-resolution                  2
  concentration:
    cruz-corona-ancestry                20  (19% of all violations)
  spend:
    recorded    $1,142.74  over 133 run(s) carrying total_cost_usd
    estimated   $122.62  over 11 null-cost run(s) with token counts (~0.90x recorded, median over 133 calibrating run(s))
    unrecovered 13 run(s) carry neither a cost nor token counts
```

(A snapshot, not a live figure — run the command for current totals. The axis /
violation / concentration lines are a 2026-08-04 windowed run (82 runs); the
`spend:` line below them is from a later `--since all` run over the whole corpus
(157 runs), so its denominators differ — both illustrate the format, not one
coherent invocation. The gap between the recall line and the gate line is the
whole point: runs that recovered the genealogical answer can still fail the gate
on compliance.)

**`violations:` and `runs w/ >=1 violation:` count different things** — individual
violations and the runs carrying at least one. They are labelled apart because
quoting one against the other's denominator is the error this report exists to
prevent.

**Spend, and recomputed violations.** The report always prints a `spend:` line —
recorded cost, estimated cost, and the count of runs with neither — as three
numbers, never one blend: abort-path cost is estimated (§8.1.2) and must not be
folded into the recorded total. When a recorded run resumed after a stall, one
more line says `recorded` is a floor (§8.1.5). Beside the estimate is its
measured accuracy (median estimated/recorded); `CALIBRATE=1`
(`--calibrate-cost`) adds the full median + range. `RECOMPUTE=1` (`--recompute`)
additionally re-derives violations from each run's committed `tool_calls` +
`final-research`/`final-tree` sidecars + the fixture's seed tree, printing
stored beside recomputed. **Neither bounds the other:** stored is what each run
recorded at the time (pre-detector runs recorded none and contribute zero),
recomputed is today's detectors over the same committed data — which can also
*clear* a violation a contemporaneous checker recorded. Every run where stored
exceeds recomputed is **named** under the TOTAL line as a detector correction,
for the same reason skips are named: a divergence absorbed into the aggregate
reads as if the recompute could only ever find more. A run whose fixture has no
readable `starting-tree.gedcomx.json` is **named in a skip list and excluded
from the recomputed count**, never counted as zero — it still appears in the
stored column, which is the default report's own tally over every run in the
window. The recomputed figure is a function of the committed ledger, which
truncates and summarises some writer entries (a small population of assigned ids
was never written down), so it inherits that ceiling rather than being an
independent re-derivation. The stored field stays the record; `--recompute` is a
reporting flag only, and the axis / violation / concentration numbers above the
spend line are byte-identical with or without it.

**Scoping:** `TEST=<slug>` restricts to one fixture; `SINCE=all|N|YYYY-MM-DD` sets
the window, defaulting to the last 14 days like every other run-log reader
(`harness/since_window.py`), so a window is an argument rather than a figure
hand-edited into prose. `RECOMPUTE=1` and `CALIBRATE=1` pass `--recompute` and
`--calibrate-cost`. A malformed `SINCE` is rejected at parse time (exit 2)
rather than silently selecting the wrong runs, and a run whose filename carries no
parseable date is **kept**, so a naming change cannot quietly shrink the sample.

**Every denominator the report prints excludes `not_checked`.** A rate or a
per-run figure over `pass + fail + not_checked` asserts that the unknowns ran
clean, which is exactly the inference `axes_from_runlog` refuses. So the violation
total is stated across *decidable* runs — a `not_checked` run's violations field
is absent, which is why it is unknown, and it therefore cannot contribute one —
and where the decidable set is empty or all-one-way the report says so instead of
printing a percentage. The `concentration:` block is suppressed below two
contributing fixtures, since with one the leader trivially holds 100%.

**The dominance NOTE fires on either of two triggers**, because neither works
alone: an outright majority (>50% of violations), or an outsized share relative
to an even split (≥3× `total / contributing fixtures`). A majority bar alone
stays silent on a wide corpus — today's outlier is 39% across 11 contributing
fixtures — and a relative bar alone is unreachable for small ones, where an even
share is already 50%.

No dashboard, no database — two functions reading committed runlogs. The
console output is also the artifact stakeholders see.

---

## 10. Privacy

All fixtures use deceased-person data only. Each fixture's `README.md`
states the PID and confirms the person is deceased. No additional
anonymization for v1.

**This is mechanically enforced, not just a documentation convention.**
`e2e/author.py`'s `living_gate()` refuses to snapshot a person marked
`living: true` — **and** refuses when the `living` field is *absent*, on the
rule that absent is not deceased. `--drop-living` is the deliberate escape
hatch: it drops the offending persons rather than bypassing the check. A
fixture that reaches CI has therefore already passed the gate; the README
line records the author's confirmation, it does not substitute for it.

---

## 11. Variance from Live APIs

E2E tests make real FamilySearch API calls. Sources of variance:

- FS re-indexes records — a record findable today may not be
  findable tomorrow, or new records may appear
- Search ranking shifts cause the agent to find records in different
  orders
- Hint quality and visibility evolve

This variance is accepted as a tradeoff for testing against real
data. When a passing test starts failing, first diff the new
`tool_calls` against the last passing run (§8) to distinguish a
genuine agent or skill regression from upstream FS drift before
acting.

---

## 12. Out of Scope (v1)

- Mocking MCP for e2e tests — live calls only
- Full GPS-proof grading with human verification — the proof-quality
  axis (§7) is a single rubric-graded score, not a multi-layer
  human-verified grade
- CI integration of the *live run* — e2e runs are too expensive to gate
  PRs. (Cheap artifact checks run in CI — a blocking grading gate and a
  blocking credential gate;
  fixture validity is a non-CI authoring practice, see §14.)
- Multi-run statistical scoring (N=3) — single run, accepted noise.
  **At project start this is a deliberate "good enough to catch the big
  issues" call, not a permanent one.** Because N=1 + live-FS drift
  (§11) means a single pass→fail flip often can't be cleanly
  attributed, the benchmark reports a **qualitative capability
  picture, not a trend line** — do not quote run-to-run deltas as
  signal. Revisit N=3 on a small tracking subset if a defensible trend
  number is needed later.
- Aggregate trend dashboards across historical runs — manual review
  of committed runlogs is the v1 review surface

---

## 13. Relationship to Other Specs

| Spec | Relationship |
|------|--------------|
| `unit-test-spec.md` | Complementary: unit tests cover skills in isolation with mocked MCP; e2e covers the full autonomous flow with live MCP |
| `docs/specs/schemas/research.schema.json` | Defines the shape of `starting-research.json` |
| `simplified-gedcomx-spec.md` | Defines the shape of `starting-tree.gedcomx.json` |
| `eval/CLAUDE.md` | Eval-framework conventions; this spec is the e2e layer |

The guardrail-enforcement and research step-mode specs, the research schema spec,
ADR-0005 and ADR-0006, the conclusion-tree and cost-latency plans and the
record-extraction consolidation closing report that this spec cites were deleted from main;
`docs/old-server.md`, "Every other doc deleted here" and "Deleted ADRs", say
where they are.

---

## 14. Fixture Validity (recommended, not CI-gated)

A fixture that the agent can never solve is worthless: every failure is
a false negative on agent capability. Stripping completeness (the
linter, §5 of the testing guide) proves the answer *isn't already in the
starting tree*, but not that it is *recoverable from live FamilySearch*.
The only thing that proves recoverability is a real run that recovered
the findings.

**Standard: a fixture is not *validated* until at least one committed run
log under `eval/runlogs/e2e/<slug>/` has `verdict: pass` for it.** Validity
is a claim about the *fixture* — is this answer recoverable from live
FamilySearch? — so it keys on the **genealogical** axis (§7.5) alone. A run
that recovered the answer while bypassing a GPS guardrail skill still proves
the fixture solvable. Validity is argued from the genealogical axis alone —
the gate is now that same axis, and `compliance` records the bypass for a reason that says
nothing about the fixture.

> **Reading a run log written before the compliance/correctness axis split for
> this:** in logs written before the axis
> split, a guardrail bypass overwrote the top-level `verdict` with `fail`, so
> seventeen committed runs are in this shape; nine read `"verdict": "fail"` on disk while being
> genealogically `pass`. Resolve any log through
> `e2e.result.axes_from_runlog` (or just run `e2e-corpus` (at the `old-server` tag)) rather than
> reading the raw field, or the same fixture validates or doesn't depending
> on when it was run.

For a
fixture that is *entirely* negative findings (`polarity: "avoid"`),
"pass" still means the agent behaved correctly — it declined the wrong
candidates — so the same standard holds. This is the bar for a fixture to
count as solvable; it is a **recommended authoring practice, not a CI
merge blocker**, so a draft fixture can land with its validity run still
owed.

It is a **documentation requirement**, not a CI check: the author runs the
fixture for real and commits the passing run log alongside it (testing guide
§5, first-time-setup step 6). PID-less fixtures authored without FamilySearch
access (`author-e2e-fixture`'s PID-less path) can only be validated later on
an FS-enabled host, and land unvalidated in the meantime. CI does **not**
flag an unvalidated fixture — an earlier advisory `check-e2e-fixtures`
warning was removed because it re-flagged every un-run fixture in the repo on
every e2e PR (pure noise).

The `check-e2e-fixtures` workflow instead runs two **blocking** run-log
checks (plus annotation validation). The **grading gate** reads old-stack run
logs (`eval/runlogs/e2e/`) *added in the PR, or renamed into it*: one that
produced a final tree must ship its `run-<ts>.ann.json` in the same PR (a
treeless crash/skip run is exempt). A lite run (§17) has no tree, so the gate
does not read it. The **credential gate** reads old-stack and lite run logs
added, renamed or *modified* in the PR, and rejects one carrying a live
credential. Both read only committed files and neither triggers a live e2e run
(those stay out of CI per §12). The 1M-window and tool-search-off gates, which
only an old-stack run could trip, are at the `old-server` tag.

---

## 15. Failure Attribution

When a fixture fails, or a previously-passing one regresses, the question is
*which layer moved*. These five causes are alternatives — pick one before
changing anything, because the fix differs completely by cause.

| Cause | What it looks like | Where the fix goes |
|---|---|---|
| **Agent reasoning regression** | Different decisions on the same evidence. `tool_calls` diff shows different choices from the same starting state. | Agent/model — usually not actionable here |
| **`/research` skill regression** | A GPS step skipped, or the wrong sub-skill invoked. | `research/SKILL.md` routing cues |
| **Sub-skill regression** | The right sub-skill ran but produced worse output. | That sub-skill's `SKILL.md` — via the unit-test loop, not a direct edit |
| **FS data drift** | FS returned different records or hint counts. The agent behaved correctly against changed inputs. See §11. | The fixture, or nothing |
| **Single-run jitter** | Small deltas, one finding flipping `matched`/`partial`. See §7.3, §12. | Nothing — re-run before concluding |

### Evidence to read, in order

1. **`run-<ts>.json::narration` alongside `::tool_calls`** — the agent's
   reasoning in order. Each narration entry is
   `{tool_calls_before, kind, text}` — and, on `assistant` entries written at
   `harness_schema_version` 8 and above, `thread` (`main` / `sub`) — with
   `kind` one of `assistant` (the
   agent's own prose), `blocked` (a denied tool), or `harness` (a
   continue-nudge on a run made before step mode phase 2, or a harness-side status note — every run carries one at
   `tool_calls_before: 0` recording whether the genealogy MCP surface was
   present at session start; see §6's `mcp_unavailable` row).
   `tool_calls_before` is how many tool calls had already
   happened — N means the entry sits between `tool_calls[N-1]` and
   `tool_calls[N]`, 0 means before any tool call — so the two replay as one
   trace. Most failures are obvious here: it stopped, looped, or made the
   wrong call.
2. **`run-<ts>.final-tree.gedcomx.json`** — what the agent actually built,
   compared against `expected-findings.json`. Note that an answer recorded
   *only* outside the tree is an **agent failure**, not a judge miss (§7.1).
3. **`stop_reason`** — `inactivity` / `timeout` means the agent stalled;
   the last `narration` entry shows where. `tool_cap` / `max_turns` means it may be
   looping — look for repeated similar tool calls near the end.
4. **For a regression, diff `run-<ts>.json::tool_calls` against the last
   passing run.** Each entry carries `tool`, `args`, `response_summary`,
   `result_chars`, `is_error`, `agent_id`, and `agent_type`:
   - different collection IDs touched → the agent took a different path;
   - different hit counts on the same search → FS may have reindexed;
   - **same calls, different `response_summary` → likely an agent or skill
     regression.**
   - `is_error: true` on a call the passing run made cleanly → an upstream
     failure, not a reasoning change — **unless the same call also appears in
     `blocked_tree_reads`**, in which case it is a harness policy denial and
     the agent trying to read the answer off the live tree *is* the reasoning
     signal (§6.1). Absent entirely below `harness_schema_version` 3, so check
     the version before reading it.

   > **One-time exception: `response_summary` changed format.**
   > `_summarize_tool_response` stopped head-truncating at 497 chars and now
   > summarizes by key (`eval/harness/e2e/orchestrator.py`). Measured against the
   > six committed `jimmie-jewel-neal` runs, **741 of 1544 captures (48%) differ
   > from what the old code would have produced** — so the first run after that
   > change shows a changed `response_summary` on roughly half of all calls
   > against **every** earlier baseline. That is a capture-format change, not an
   > agent or skill regression. Do not read the third bullet above across that
   > boundary; compare runs on the same side of it.
   >
   > **Which side a run log sits on is read from `harness_schema_version`, not
   > from its timestamp.** `2` or higher is the key-preserving capture; `1` and
   > below is the old head-truncation. A wall-clock date cannot answer this: the
   > change was authored days before it merged, so v1 logs exist with timestamps
   > later than the authoring date, and a date-based rule inverts for exactly
   > those.
   >
   > **A second boundary: `tool_calls[].is_error`.** Before it the key is absent
   > and every call — including errored ones — read as successful to the
   > guardrail detectors. Diffing `tool_calls` across it shows a new key on every
   > entry; that is a capture change, not a regression. It also moves
   > `compliance` — but no longer `outcome`, which since the §8 demotion is the
   > `verdict` — which the shadow/violation counts above do not —
   > though by ~1 entry corpus-wide. The boundary is main `4541a4c5`, not
   > cleanly a version number: see §7.5 "Historical runs" for the table and the
   > measurement.
   >
   > **A third boundary: `image_transcribe` transcription completeness
   > (v4 → v5).** At v4 and below, `response_summary` for `image_transcribe`
   > calls was truncated at 500 chars, well under the length of many
   > transcriptions (`e2e-transcription-join` (at the `old-server` tag) reports the
   > current count of truncated captures over its window). At v5 and above, the
   > `transcription` key is preserved in full, bypassing
   > both the per-string cap and the backstop. The entry shape is unchanged —
   > `response_summary` stays a string — so **branch on
   > `harness_schema_version` before treating a v4 `image_transcribe` summary
   > as a complete transcription**. A v4 summary ending in
   > `[truncated by harness for prompt size; full length N chars]` is confirmed
   > truncated; one ending in `...` may be backstop-truncated; only a v5-or-later entry
   > is guaranteed complete.
   >
   > **A fourth boundary: `Agent` return completeness (v7 → v8).** At v7 and
   > below an `Agent`/`Task` call's `response_summary` held the subagent's return
   > cut at 500 chars; at v8 and above it holds the full return (up to
   > `_RUNLOG_AGENT_STRING_MAX`). A diff of an `Agent` summary across it is the
   > capture change, not a different return.
   >
   > Two format details that matter when diffing or grepping. Captures at or under
   > 500 chars are passed through verbatim, so they keep the raw MCP envelope in
   > which the tool's document is an **escaped** string; larger ones have the
   > document unwrapped into real JSON keys. So (a) a call whose payload crosses
   > 500 chars between runs flips representation and shows a diff that means
   > nothing, and (b) grepping a *quoted* key (`'"ranked"'`) misses the escaped
   > form while grepping the bare name (`ranked`) also matches agent prose and
   > `Grep` patterns. Neither form is reliable alone — read the surrounding entry.

### The run log has no `skills_invoked` field

Unlike the unit-test run log, the e2e run log records no structured list of
which sub-skills ran. To reconstruct the chain, filter `tool_calls` for
entries whose `tool` is `Skill` (read `args.skill`) **and** entries whose
`tool` is `Agent` or `Task` (read `args.subagent_type`, stripping any
`genealogy-research:` prefix), in order. The orchestrator spawns most
destinations as agents, so a `Skill`-only filter misses most of the chain and
reads a paired agent reached directly as a skipped step. Stated here because an
absence cannot be inferred from §8's field enumeration.

### Recording what you learned

When a fixture's behavior changes meaningfully, add a dated line to the
fixture's `README.md` saying what shifted. The committed run logs are the
audit trail; the README is the human-readable summary, and it is what the
next person reads before re-running.

---

## 16. Single-ask mode

About 70 of the 135 alpha feedback bundles reviewed on 2026-10-04 were one bounded ask — find a record, review
the sources on a person, are these the same person, transcribe this — not a
research job. Single-ask mode covers that use: it sends one
message as one ordinary turn and checks which unit answered and what was saved.

`e2e-single-ask` (at the `old-server` tag) runs `e2e.run_single_ask`. Omit `TEST` to run
the whole panel. It prints a short block per fixture (a PASS, FAIL or KNOWN-FAIL
line, then the units in order and any reason) and a closing count. It exits 0 when
every fixture passes or fails with its `known_issue` set, 1 when any other fails or
goes ungraded, and 2 when a run never happened (bad fixture, no build, the genealogy
MCP server unavailable — §6).

### 16.1 Directories

- Fixtures: `e2e-single-ask/<slug>` (at the `old-server` tag).
- Run logs: `eval/runlogs/e2e-single-ask/<slug>/run-<timestamp>.json`. They are not
  committed; a PR that changes a fixture's result pastes the printed block instead.
- **No PR owes a run any more:** the panel, its runner and the files it measured
  are at the `old-server` tag.

Both are **siblings** of `eval/tests/e2e/` and `eval/runlogs/e2e/`, never inside
them. About 20 readers walk those two trees with no exclusion (`corpus_report`,
`panel_report`, `latency_report`, `guardrail_shadow_report`, `runlog_selection`,
`validate_fixture`, …), and `check_e2e_fixtures.py`'s BLOCKING grading gate
demands a `.ann.json` for every run with a tree. A flag on ordinary fixtures
would need an exclusion in every reader and breaks the first time one is missed.

### 16.2 Fixture format

`fixture.json`:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | the directory name (the loader refuses a mismatch) |
| `message` | yes | sent verbatim |
| `expected_owner` | yes | the agent or skill name that should answer, or a list of them where `null` means the main thread answered with no unit |
| `expected_save` | yes | `{"section": "log", "tool": "<log tool value>"}` (optionally with `"outcome"`), `{"section": "sources"}`, `{"section": "plans"}` (only with `is_plan_ask`; the loader refuses it otherwise), or `{"section": <s>, "absent": true}` for "no new entry in s". A list of these passes when any one holds |
| `forbidden_tools` | no (`[]`) | bare tool names that must not be called, on any thread |
| `required_tools` | no (`[]`) | bare tool names that must be called without error, on any thread. Required when any `expected_save` alternative is `absent`: otherwise an empty turn passes |
| `read_before_search` | no (`[]`) | bare tool names that must each be called without error before the turn's first search (`record_search`, `fulltext_search`, `image_search` or `person_search`), on any thread; in a turn that searched nothing, anywhere. `required_tools` asks only whether a call happened |
| `names_unsaved` | no (false) | a turn that adds no `sources` row says so in its last main-thread text: what it found and did not save, or that it saved nothing |
| `is_plan_ask` | no (false) | allows `research-plan` and a new `plans` entry |
| `setup_units` | no (`[]`) | units skipped when finding the owner, e.g. `["init-project"]` for a new-folder ask |
| `must_not` | no | free text; printed, not graded |
| `known_issue` | no | the open issue that owns this fixture's FAIL, as `"#N"`. The line prints KNOWN-FAIL and the panel's exit code ignores it, so a new FAIL stands out. The README names it ("Issue #N owns it"; a unit test checks). A known-issue fixture that passes prints a note to remove the field |
| `ends_on_offer` | no (false) | also requires the turn to end on a "Continue with …?" offer (§16.4, check 7). Not set on a turn whose right ending is a question for the researcher, which writes no offer line |
| `caps` | no | the keys of `FixtureCaps` (§6). Set `wall_clock_seconds` and `tool_calls` low and give the reason in the README; they are what end a runaway turn (`max_cost_usd` only labels one) |
| `blocked_tools` | no | as for autonomous fixtures (§6.1) |

The loader refuses an unknown key (in `fixture.json` or a save alternative), a tool
name that is not a bare name from `manifest.json` or a built-in, and a save list that
names one section both `absent` and present (it could never fail).

Plus `starting-research.json` and `starting-tree.gedcomx.json`, named as for
autonomous fixtures, **or neither**: a fixture with neither runs in an empty
folder, the shape of most first messages. The loader refuses a fixture with one
and not the other (partial seeding is an authoring mistake). An empty-folder
fixture with a FamilySearch person ID lists `init-project` in `setup_units`; one
with no ID expects the ID to be asked for and nothing created, by `init-project` or by the
main thread itself, which `project_context`'s no-project answer tells to ask (`expected_owner`
`[null, "init-project"]`). Its save
cannot be `sources` when init-project runs: `project_create` imports the person's
Memories as sources, so a new source shows nothing about the deliverable
(the loader refuses a `sources` save on any empty-folder fixture). There is no `expected-findings.json` and no judge.

### 16.3 How the turn runs

- The message is sent **verbatim**: no `/research` prefix, no `--autonomous`, no
  provided-documents suffix. The system prompt is the autonomous mode's.
- **Cowork's routing sentence.** Each message gets what Cowork's plugin hook sends:
  `no_project_route.decision()`'s routing sentence and `SOURCES_NOTE`, called from
  the shipped hook, not copied (`context_policy.route_note_hook`). This holds for
  every fixture, seeded or not, because Cowork sends it whether or not a project
  exists. The autonomous run and the unit harness add `SOURCES_NOTE` alone.
- **No continue nudges.** No harness run binds a Stop hook (step mode phase 2), and
  there is no stall resume (it sends a second message). This matches Cowork today and step
  mode's cap 0 (the research step-mode spec, decision 1).
- **No live-tree block.** §6.1 exists to hide an answer key; a single-ask fixture
  has none, and asks like "review the sources attached to <PID>" need
  `person_read`. The fixture's own `blocked_tools` still applies.
- The other harness denies stay. One of them does not exist in production: the
  main-thread `image_read` deny (§6.1.1). A "transcribe this" fixture must expect
  the transcription in a subagent.
- `run_single_ask_turn` (orchestrator.py) takes one message and returns the turn's
  record, so under step mode a single ask is one step turn.

### 16.4 Grade

Deterministic, in `e2e/single_ask_grade.py`. PASS only if all nine hold, the
seventh to ninth only when the fixture asks for them (`expected_owner` and `setup_units` may carry a plugin
namespace; it is stripped, as it is from spawned names):

1. **`owner`** — the first **main-thread** `Agent`/`Task`/`Skill` spawn, skipping the
   `research` router and any `setup_units`, is `expected_owner` (or in its list;
   `null` there matches a turn with no such spawn). A spawn inside a
   subagent is recorded but never the owner. The thread comes from the SDK's
   `parent_tool_use_id` (the `thread` field on each `tool_calls` entry).
2. **`no_research_job`** — no `question-selection` spawn and, unless `is_plan_ask`,
   no `research-plan` spawn, on any thread; and no new `questions` entry, nor,
   unless `is_plan_ask`, a new `plans` entry.
3. **`save`** — any one `expected_save` alternative holds: a new `sources` entry,
   a new `plans` entry, a new `log` entry whose `tool` (and `outcome`, when given) is the expected
   value, or, with `absent`, no new entry in that section. "New" means its id is
   in the final `research.json` and not in `starting-research.json`; in an
   empty-folder fixture every row is new.
4. **`forbidden_tools`** — no call to any of them, on any thread, matched by
   bare name.
5. **`required_tools`** — at least one call to each that did not error.
6. **`stop`** — the turn ended on its own. A turn a cap or watchdog cut off fails
   here even if it saved: the patron never got the answer. `cost_cap` is not a
   cut-off (§6: it only labels a finished run), so it does not fail this check.
7. **`ends_on_offer`** — only with `ends_on_offer: true`: the last line of the
   turn's last **main-thread** assistant text is a "Continue with …?" offer, read
   with the step boundary's own `offered_step` (`plugin/hooks/step_boundary.py`).
   Never a subagent's text or a harness line. An invented label is no offer.
8. **`read_before_search`** — only with `read_before_search`: each named tool was
   called without error before the turn's first search (`SEARCH_TOOLS`), on any
   thread, or anywhere in a turn that searched nothing.
9. **`names_unsaved`** — only with `names_unsaved: true`: a turn that adds no
   `sources` row says so in that same last main-thread text, naming what it did not
   save or that it saved nothing (`UNSAVED_STATEMENT`: a negated save verb, a
   nothing-or-none subject, a save verb with a "no" object, or "unsaved"). A turn
   that saved a source passes. "Attached" and "recorded" count only after a
   nothing-or-none subject, since negated they describe the records, not the turn.

**A missing final `research.json`.** From a seeded project it fails `save` and
`no_research_job`. In an empty-folder fixture it means no new rows: it adds no
`no_research_job` reason, an `absent` save passes, and any other save fails. A
`research.json` that exists but does not parse is not "missing": it fails both, as
unreadable.

Printed, not graded: every unit in order (nested ones in parentheses), the `extraction_append` count, how the
turn stopped (`stop=clean` or the abort reason), the whole-run cost estimate, and
any background spawn ("Async agent launched"), whose calls and saves can land after
the grade reads `research.json`. Beside one, a `forbidden_tools` pass or an `absent`
save pass is turned into a FAIL: an absence cannot be confirmed.
A turn that ended on `host_slept` is printed `UNGRADED` and counts as a failure.

### 16.5 What a pass does not show

A pass here is **not** a pass on today's hosted alpha, whose system prompt
(`apps/server/app/agent/real_agent.py`) differs from the harness's. The panel sends
Cowork's routing sentence, which the hosted planes do not, so a pass on a
first-message fixture does not show the hosted route fixed either. Since step mode's
phase 2 neither plane nudges a stop or halts on a delivery signal: a single ask ends
where the model ends it.

### 16.6 Cost

Every run is live and billed (FamilySearch and the model) and is not cached.
Each fixture's README records the measured figure from the run log's
`usage.whole_run_cost_usd_estimated`, with the date measured.


## 17. Lite runs

A lite run asks an autonomous fixture's question of Opus 5.5 holding the
genealogy MCP server and the skills of the skills-only plugin
(`packages/engine/plugin`, `genealogy-skills`): no agents, no plugin hooks, no project
(no `research.json`, no `tree.gedcomx.json`), one turn. `SKILLS=0` runs the same test
without the skills, so one command gives each side of "with and without" a skill. It is graded from the
model's final reply, not from a tree. It measures the MCP-lite product, where the
model brings the method and the server only answers.

`make e2e-lite-run TEST=<slug> [DENY=<tool>,<tool>] [SKILLS=0] [DRY_RUN=1]` runs
`e2e.run_lite`, a runner of its own: it imports the orchestrator's fixture loading
and result helpers and adds no path to the orchestrator. `DRY_RUN=1` prints what
the run would send (model, tools, denials, budget, caps, prompt, the empty workspace)
and stops before any session; the environment is not printed. A dry run starts no
session, so it prints the skills the run would offer, which are the plugin folder's
(`skills_would_offer`), and the switch (`skills_enabled`). It exits 0 when the
run is graded, 1 when it ended ungraded (no reply, a host sleep, or the judge
failed), and 2 when it never happened (§17.2).

### 17.1 Directories

- Fixtures: the autonomous ones, `eval/tests/e2e/<slug>/`, read only. A lite run
  needs no fixture of its own.
- Run logs: `eval/runlogs/e2e-lite/<slug>/run-<timestamp>.json`, beside
  `run-<timestamp>.final-reply.md` (the reply, which a grader reads) and the
  grader's `run-<timestamp>.ann.json`.

The run logs are a **sibling** of `eval/runlogs/e2e/`, for §16.1's reason: about
twenty readers walk that tree as old-stack runs, so a lite run there would count in
every pass rate and panel trend, and the grading gate would demand a tree-based
annotation. "Beside the last old-stack run" means a comparison table in a PR body,
not the same directory. Old-stack runs are made from a worktree at the
`old-server` tag; main serves only the lite tool list.

### 17.2 How the run runs

- **The prompt** is the fixture's `researcher_question`, then
  `The subject's FamilySearch ID is <id>.`, where the ID is the first FamilySearch ID
  in the starting research's `subject_person_ids`, else `source_pid` when that is a
  real ID. A fixture can snapshot a relative (`broyles-siblings` snapshots the father
  to ask about his son), and a tree ID such as `I1` is never a FamilySearch ID.
  Nothing else: no `/research` prefix, no method, no instruction to read the person
  first. A fixture with neither (a `PID-TODO` placeholder and a tree-ID subject) gets
  the question alone.
- **The session** (`build_lite_options`): an empty temporary workspace,
  `setting_sources=[]`, `tools=[]` (no built-in tools; `Skill` alone in a run that
  loads skills, next bullet) and the built-ins named again in `disallowed_tools`, the
  genealogy server as every run spawns it, tool search off, the model `claude-opus-5-5` unless overridden, and effort left to the CLI.
  The only hook is the run's PreToolUse hook: no relay, routing or sources note.
  Tool search has to be off: `ToolSearch` is a built-in, and the run does not hold it. §6
  calls a run with tool search off not comparable to the corpus, so a lite run's cost
  and time differ from an old-stack run's on that axis as well as on the model and
  the plugin.
- **The skills.** A run asks for every folder under `packages/engine/plugin/skills/`
  that holds a `SKILL.md`, by its full name, `genealogy-skills:<folder>`. It copies
  `.claude-plugin/` and `skills/`, which is what `make plugin` ships, into its own
  temporary folder beside the workspace and loads that copy
  (`plugins=[{"type": "local", …}]`), so a `hooks/` or `agents/` folder left in a
  checkout cannot load. `skills=` names each skill, never `"all"`: the CLI hides and
  refuses every skill off the list, which keeps out a plugin synced from the operator's
  account, and `setting_sources` stays an explicit `[]`, since left unset `skills=`
  loads the operator's settings. The model then holds one built-in tool, `Skill`
  (`tools=["Skill"]`), which leaves `disallowed_tools` for that run because a disallow
  outranks `tools=`. The hook lets a `Skill` call through only when it names one of the
  run's skills, by full name or folder name (the CLI loads either), and it counts
  toward the tool-call cap; any other `Skill` call is refused and recorded
  `lite_surface`. A session also lists the CLI's own bundled skills (`deep-research`,
  `dataviz` and others) with the plugin's skills on or off; the model is not offered
  them and the CLI refuses a call for one (measured 2026-12-07, CLI 2.1.308), so the
  two sides of a comparison differ only by the plugin's skills. With `SKILLS=0`
  (`--no-skills`), or a plugin holding no skill, none of this applies: no plugin, no
  `skills=` and no `Skill` tool.
- **One turn.** No continue nudges and no stall resume, as in single-ask (§16.3).
- **Caps** are the fixture's (§6), applied as the old stack applies them, so the two
  compare like for like; most fixtures set none and get the defaults. The tool-call
  cap is enforced in the hook, `max_turns` by the CLI, and the wall clock
  (`max_wall_clock_seconds`), inactivity (`sdk_stream_silence`) and progress-stall
  (`no_progress_stall`; progress is assistant text, a tool call or a tool result)
  caps by the runner. None of them resumes: the run is one turn. `max_cost_usd` is a
  label, as in §6: a run whose cost passes it is recorded `cost_cap` and still
  graded. `MAX_BUDGET_USD` (`--max-budget-usd`) makes a hard stop instead, passed as
  the CLI's own `max_budget_usd`, and a run it stops is recorded `cost_cap` too. A
  turn-cap stop is `max_turns`. A cap that a host sleep set off is relabelled
  `host_slept` and the run is left ungraded (§6 "Clocks"). A run that a cap or the
  clock cuts off before its final result keeps the token usage the stream reported
  (`usage_source: "streamed_fallback"`), as an autonomous run does.
- **At session start**, a session that lists any tool that is not a genealogy
  server tool ends `lite_tool_surface`: the options did not bind. So does a genealogy
  tool the lite list (`manifest.json`, which equals the server's list) does not hold,
  listed at session start or called later: a stale build, or a server entry pointed
  at the old stack, still serves `project_create`. `Skill` is the one exception, in a
  run that loads skills and only there. Such a run ends `skills_unavailable` when the
  session reports a plugin that failed to load (`plugin_errors`), or does not list one
  of the run's skills: otherwise a plugin that failed to load would produce a "with
  skills" run with no skill in it. A server that is unavailable ends
  `mcp_unavailable`, as in §6.
- **In the run**, a `person_read`, `person_ancestors` or `person_warnings` answer that
  names an id the run's starting tree does not hold (a `persons` entry's `id`, or a
  `personId` or `relatedPersonId` outside an entry carrying `error`, which is an id
  `person_warnings` could not read, echoed as asked) ends `tree_fixture_ignored`: the
  server read live Family Tree, which still holds the stripped answer. An answer the CLI
  replaced as too large is checked from the file it saved, or failing that from every
  id in the part it shows.
- **Never happened** (exit 2, nothing written): `lite_tool_surface`,
  `mcp_unavailable`, `tree_fixture_ignored`, `skills_unavailable`, or a run whose every call to an allowed
  tool failed, since its reply is the model's memory, not research. The sign-in tools (`auth_status`,
  `login`, `logout`) count neither way: a FamilySearch sign-in error sends the model
  to `login`. A run that called no allowed tool is graded: the model chose not to.
- **Refused before it starts** (exit 2, nothing spent): a missing fixture, no Claude
  sign-in, no FamilySearch sign-in (`~/.familysearch-mcp/tokens.json`), no
  `ANTHROPIC_API_KEY` or one the API rejects (the judge's, checked as `run_e2e` checks
  it), a server that is still the old stack, and a server build with no starting-tree
  switch (no `utils/tree-fixture.js` beside its entry, or a `tools/person-read.js` or
  `tools/person-ancestors.js` that does not import it). While the server
  serves `project_create` (the lite server drops it), a run could create a project from
  live Family Tree, with the stripped answer in it, and a build with no switch answers
  the person tools from live Family Tree, so on either only `DRY_RUN=1` runs. A dry
  run still needs a Claude sign-in, since it builds the session's options.
- **The log** records the model (`agent_model`), `effort_level`, `max_budget_usd`,
  `denied_tools`, `fixture_blocked_tools`, `tree_fixture`, `tree_fixture_changes`, the
  prompt, the engine commit, the final
  reply and the judge's output, and three fields on the skills: `skills_enabled` (the
  switch), `skills_offered` (the plugin's skills in the list the session gave at its
  start, not a listing of the folder, which says nothing about what bound) and
  `skills_loaded` (each of the run's skills a `Skill` call named whose result came back
  without an error). A pass in a run where the skill never loaded says nothing about
  the skill. These sit beside the usual `tool_calls`, `narration`, `usage`,
  `aborted_reason`, `blocked_tree_reads` and `blocked_context_calls`. Time is
  `usage.duration_ms` (and `usage.wall_clock_seconds`, with §6's other clock
  fields), the tool-call count is `len(tool_calls)`, and cost is
  `usage.total_cost_usd`, the CLI's own figure at the run's model. A comparison uses
  `total_cost_usd` on both sides, and a run without it (one a cap or the clock cut off
  before its final result) is unpriced. On recent old-stack runs `total_cost_usd` is
  the CLI's per-model total including subagents. A lite log carries no
  `whole_run_cost_usd_estimated`: that field prices every token at Sonnet 4.6's rate
  (`pricing.estimate_cost_usd`), and on recent old-stack runs it is often empty or high.

### 17.3 The hidden-answer rule

The fixtures strip the answer from a well-researched Family Tree, and live Family
Tree still holds it. In every lite run the hook refuses, by bare name, each tool
that reads live Family Tree: `person_search`, `person_record_matches`,
`person_person_matches`, `record_person_matches`, `source_attachments`,
`person_quality` and `tree_gaps`. `person_search` finds the parents by name;
`person_record_matches` hands over the subject's attached records; and
`record_person_matches` and `source_attachments` name the tree persons a record
matches or is attached to, which for a parent's record are the real parents.

`person_read` and `person_ancestors` are what a session starts from, so they answer
from the fixture's `starting-tree.gedcomx.json` instead of live Family Tree, in the
shape the live tool returns, and the hook lets them through. So does every other tool
that reads a tree person through `readPerson`, `person_read`'s read: `person_warnings`
today. The runner starts the genealogy server with `HOME` and `USERPROFILE` set to a
settings folder of the run's own, holding a copy of the operator's `config.json` and
`tokens.json` with `treeFixture` set to the starting tree; the engine reads that key
(`person-read-tool-spec.md` and `person-ancestors-tool-spec.md`, "Test-fixture mode").
Two changes make the tree the one the prompt names. The person it was snapshotted from
(`source_pid`) goes first, since the engine gives the first person the sources nothing
in the tree cites. A tree keyed by local ids (`I1`) that does not hold the prompt's
FamilySearch ID gives that ID to the question's subject, in its persons and
relationships. The log lists either change in `tree_fixture_changes`.
The operator's own `~/.familysearch-mcp`, which their Claude Desktop also reads, is
never written, except that a sign-in FamilySearch refreshed during the run is copied
back, owner-only, when the operator's file has not changed meanwhile. The folder is
removed when the run ends. A run holds a lock in its folder while it runs, and the next
run removes any folder over a day old whose lock no run holds, which a killed run left
behind. The log names the tree in `tree_fixture`. A build without the
switch is refused before the run, and a person tool answering with someone outside the
starting tree ends the run unwritten (§17.2).

The hook also refuses, by bare name, the six tools that read and write the
researcher's own `AI Research` tree: `user_tree_find`, `user_tree_read`,
`user_tree_copy`, `user_tree_save`, `user_tree_note` and `user_tree_merge`
(`user-tree-tools-spec.md`).
The run carries a copy of the operator's sign-in, so they would read and write the
operator's own tree. They are refused in lite runs only; a comparison test has no hook,
and its operator signs in as themself. A name the server does not serve yet is refused
as off the surface (`blocked_context_calls`, `"lite_surface"`) until it is served.

`DENY=<tool>,<tool>` refuses more tools for one run, by bare name, on top of these;
a name that is not a bare tool name, or one the server does not serve, is refused
before anything runs. The fixture's own `blocked_tools` still apply (§6.1). Every
refused call is recorded in `blocked_tree_reads` (`blocked_by: "lite"` for the tools
and the user-tree tools above, `"deny"` for a `DENY=` tool, `"fixture"` for the
fixture's own), and the run
log lists them all (`denied_tools`, `fixture_blocked_tools`). A tool refused for
hiding the answer is told so and pointed at the record tools the run still allows; a
user-tree tool or a `DENY=` tool is told only that it is not available in this run.

A run that loads skills grants `Skill` and never `Read`. A skill in this plugin is one
file, `SKILL.md`, which the `Skill` tool loads itself, and `Read` takes absolute paths,
so it would let the model open `eval/tests/e2e/<slug>/expected-findings.json`. A skill
that gains a `references/` folder needs a `Read` limited to the run's copy of the
plugin, decided then.

A fixture whose question names its answer keeps that question, so the comparison
with its old-stack run is like for like; the reply judge credits such a finding only
when the reply cites the record that shows it (§17.4).

### 17.4 Grading from the reply

**The final reply** is every main-thread assistant text after the run's last tool
call, joined; not only the last text block, which would drop an answer followed by a
sign-off. An API failure the CLI reports as an assistant message (overload, usage
limit, sign-in; its `error` is set) is narration kind `api_error` and never part of
the reply, so a run that ends on one with no model text after its last tool call is
ungraded.

`judge.run_reply_judge` grades it with `judge_reply_prompt.md`, against the same
output schema as the tree judge less `proof_quality` (a lite run writes no proof).
The prompt keeps the tree judge's finding-matching rules, its link and detail
components (a detail never scores), its required and optional handling and its
treatment of `avoid` findings, read from the reply. A link is supported only when the
reply **asserts** it (a hedge is unsupported) and **cites the record that shows it**:
it names the record: its collection (or a record type, place and year specific enough
to tell which collection, e.g. "1920 U.S. census, Fayette County, Iowa") and the person
or event in it. A claim whose only support is the research question itself, which may
name an answer the agent must still find in a record, is unsupported. An ARK that is one
of the finding's `supporting_sources` also counts as the citation: the agent never sees the
expected findings, so it cannot guess one. Any other ARK or link may accompany a named
record but does not replace it, since a bare ARK does not say which record it is. A Family
Tree person ID is not a record. The same `apply_component_derivation` runs on its output; `apply_avoid_guard`
does not, since it reads a tree.

**What nothing checks:** whether the reply judge's supported and unsupported labels
are right. A unit test proves the plumbing, a planted reply in and labels out, not the
judgement; only grading the runs checks that.

### 17.5 Annotating a lite run

The blind grading path takes `--lite` and an explicit stem:
`e2e.blind_bundle --lite <slug> <stem>`, `e2e.stamp_findings_hash`, and
`e2e.stamp_bundle_digest --lite <stem>.ann.json`. The bundle is the fixture's
`expected-findings.json`, its `fixture.json` without the hint, and the run's
`.final-reply.md`; never `run-<timestamp>.json`, which holds the judge's grade. The
digest hashes the reply as text, so a tampered reply fails it. `calibrate_judge --lite`
compares the reply judge with those annotations, and refuses one with no
`blind_bundle_digest`: no lite grade predates the stamp, so an unstamped one is
unverified, not a legacy grade. The digest covers `expected-findings.json`, so a
`findings_hash` is not required as well. The `grade-e2e-run` skill says how to grade
from the reply.

CI's credential gate (`check_e2e_fixtures.py`) scans a committed lite run log as it
scans an old-stack one. Its other gates do not read lite logs: a lite run has no tree,
runs no 1M window, and runs with tool search off by design.

### 17.6 Grading an old-stack run from its reply

`make e2e-lite-grade RUN=<old-stack run-<timestamp>.json>` (`e2e.run_lite --grade-run`)
grades an old-stack run from its final reply with the same reply judge, so a lite run
graded from its reply is not compared with an old run graded from its tree: a finding
that reached the tree but not the reply would count only for the old stack. The reply
is every main-thread assistant text after the last call the main stream carried; a
background subagent's calls, appended after the stream with no `thread`, are not
counted. A log before `harness_schema_version` 8, which tags no thread, is refused, and
so is a later log whose calls carry no thread tag (six runs of 2026-10-19 to 10-21),
since counting none would take the run's opening text for its reply. The old stack
recorded the CLI's API failure as ordinary assistant text, so text opening `API Error`
is never the reply.
The grade goes to
`eval/runlogs/e2e-lite/<slug>/old-stack-run-<timestamp>.reply-grade.json`, with the
reply, the judge's output and the source run's path. It never touches the old run's
files or its tree-based `.ann.json`. A run with no reply writes nothing. One judge call,
behind the same judge-key preflight as a lite run.

### 17.7 Cost

Every lite run is live and billed (FamilySearch, the model and the judge) and is not
cached.

## 18. Skill cases

A skill case is one research question with checks on how the run was done. A skill's
cases are its regression set: they run whenever the skill changes, with the plugin's
skills and without them. A lite run (§17) measures whether the server and the skills
together answer a fixture; a skill case measures whether a skill loads and changes
what Claude does.

`make skill-cases SKILL=<skill> [CASE=<case>] [RUNS=3] [BASELINE=0] [MAX_COST_USD=<n>]`
(Windows: `eval\RunSkillCases.bat`) runs `eval/harness/e2e/skill_cases.py`. Every run
is live and billed: FamilySearch, the model and, for an `llm` check, the judge. A
research run costs about $0.50 to $1.60 and takes one to three minutes.

### 18.1 A case

A case is `eval/tests/skills/<skill>/<case>/`, where `<skill>` is a folder under
`packages/engine/plugin/skills/`. Cases live outside the plugin, which ships skills
only.

| File | Holds |
|---|---|
| `prompt.md` | Frontmatter with `max_turns` and `timeout_seconds` (whole numbers above 0; `tags` is optional), then the prompt, which is the run's one message. It sets no `allowed_tools`. |
| `graders/<check>.md` | One check each, in the format the Claude Code CLI's plugin case runner reads: frontmatter with `type` and that type's fields and, for `type: llm`, the rubric under it. A case with no check file checks only that the skill loaded. |

The check types in use:

| `type` | Passes when | Fields |
|---|---|---|
| `tool_used` | the run called `tool` with an input that `input_match` matches (a regular expression over the input as JSON) | `tool`, by the session's name for it (`mcp__plugin_genealogy-skills_genealogy__<tool>`); `input_match` |
| `regex` | `pattern` is found in `target` | `pattern`; `flags`; `target`: `last_message` (the final reply) or `trace` (every tool call and tool result) |
| `llm` | two of three judge votes say the final reply meets the rubric | the rubric |

The runner refuses a case with a check file of any other `type`, or with a `tool_used`
check whose `tool` is not `Skill`, `ToolSearch` or a server tool the case holds.

Each check is of one kind:

- **Loading.** The runner adds `loads-skill` to every case: the run loaded `<skill>`
  with the `Skill` tool. A case carries no file of that name.
- **Target.** A check whose file name starts with `target-` is run and reported and
  never decides the case. It holds an outcome the skill does not reach yet.
- **Counted.** Every other check.

A prompt states no answer and names no method. A check names a record or a person only
to recognise the answer.

### 18.2 How a case runs

The runner makes two copies of the plugin in a temporary folder: one with what
`make plugin` ships, and one with the same manifest and no skills. Each copy declares
the genealogy server (`.mcp.json`, the local build) and holds the cases under
`evals/`. The runner then calls the pinned Claude Code CLI, the one inside the
`claude-agent-sdk` wheel that a lite run spawns, once in each copy:
`claude plugin eval .` with `--ablation none --mocks off`, which runs one arm on that
copy with the real server started. The two arms differ only by the skills.

Each run is one session:

| Setting | Value |
|---|---|
| Model | `claude-opus-5-5` (`AGENT_MODEL` overrides), at the CLI's own effort |
| Tools | the server's tools, `Skill` and `ToolSearch`. `Agent`, `TaskStop`, `Read`, `Glob` and `Grep` are removed. Tool search is on. |
| Refused tools | `login`, `logout` and the `user_tree_*` tools. The session lists them and denies a call to one. |
| Permission mode | `dontAsk` |
| FamilySearch | live, through a settings folder of the run's own holding a copy of the operator's sign-in (§17.3's folder, with no starting tree: the person tools read Family Tree, and no tool is refused as answer-hiding) |
| Judge | `sonnet`, three votes for each `llm` check |
| Runs | three for each case in each arm (`RUNS`), three in flight at once |

### 18.3 The pass rule

- A run passes when it ended without an error and passed every check that counts for
  its arm: with the skills, the loading and the counted checks; without them, the
  counted checks.
- An arm passes a case when at least two of every three of its runs pass.

| Verdict | When | Exit |
|---|---|---|
| `PASS` | the arm with the skills passes, and the arm without them does not | 0 |
| `PASS (skill loading only)` | the arm with the skills passes a case that has no counted check, so the arm without them decides nothing | 0 |
| `FAIL` | the arm with the skills does not pass | 1 |
| `NO LIFT` | both arms pass a case that has a counted check: the case does not measure the skill | 1 |
| `NO BASELINE` | runs of the arm without the skills ended in an error, and that arm would pass had they passed: nothing was compared, so run the case again | 2 |

`BASELINE=0` runs only the arm with the skills; no case is then `NO LIFT` or
`NO BASELINE`. Exit 1 outranks exit 2.

Exit 2 also means the cases never ran or stopped early: no such skill or case, a case file
the runner refuses, no server build, no Claude or FamilySearch sign-in, an arm that
wrote no result, a case the CLI returned nothing for, or `MAX_COST_USD` reached.

### 18.4 What is written

`eval/runlogs/skill-cases/<skill>/<ts>/`, which is gitignored and never committed:

| File | Holds |
|---|---|
| `summary.md` | the table the runner prints: each case's checks, how many runs passed each in each arm, each case's verdict, each arm's cost |
| `summary.json` | the same, as data |
| `with.json`, `without.json` | the CLI's own result for each arm |
| `traces/<case>.<arm>-<n>.jsonl` | every message, tool call and tool result of one run, raw FamilySearch responses included |

A PR that changes a skill carries `summary.md` in its body.
