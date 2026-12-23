# E2E Test Specification

**Project:** Genealogy Research, the MCP-lite genealogy server
**Scope:** The e2e fixtures under `eval/tests/e2e/`, the lite runs that ask them of
Claude holding the server's tools (`make e2e-lite-run`), the judges and the human grades
that score those runs, and the skill cases that guard each skill (`make skill-cases`)
**Status:** Live. The runners are `eval/harness/e2e/run_lite.py` and
`eval/harness/e2e/skill_cases.py`.

Sections 5, 6, 8, 9, 15 and 16, and subsections 7.2.1 and 7.5, described how the old research agent
ran a fixture and how its runs were graded. They are in this spec at the `old-server` tag
(`git show old-server:docs/specs/e2e-test-spec.md`; `docs/old-server.md`). The other
sections keep their numbers, so citations of them hold.

---

## 1. Overview

An e2e fixture snapshots a real, well-researched FamilySearch person's tree, strips a
focused subset of it (the "answer"), and records what was stripped as the findings a good
answer recovers. The starting state and the expected findings are committed; the research
runs live.

A **lite run** (§17) asks the fixture's question of Opus 5.5 holding the genealogy MCP
server's tools and, unless `SKILLS=0`, the skills of the skills-only plugin: one turn, no
project, no files. The person tools answer from the fixture's starting tree, and the tools
that would read the stripped answer off live Family Tree are refused (§17.3). A judge
grades the model's final reply against the expected findings (§7, §17.4), and a
genealogist grades the same reply blind (§7.4, §17.5).

Fixtures are **benchmarks**, not regression checks. A run is graded on **recall**: did the
reply recover the expected findings, each asserted and tied to the record that shows it. A
skill's per-change regression set is its skill cases (§18). A lite run is made on demand,
for the fixtures named on the command line; no flag runs them all.

The old stack's committed runs, under `eval/runlogs/e2e/`, are the baseline a lite run is
compared with. They were graded from the agent's final tree (§7.1). `make e2e-lite-grade`
grades one from its final reply instead, so the two compare on the same footing (§17.6).
Nothing on main writes a new old-stack run.

**What this benchmark does and does not claim.** Recall measures fact recovery, not sound
reasoning: a run can reach the right answer from a single weak match and still pass. What
is only sampled, not guaranteed, is restraint from over-claiming, through negative findings
(§3.4.1). Read together, the benchmark is a strong capability signal; it is not a
certification that the model does sound, verifiable GPS research. **Do not describe it as
the latter to stakeholders**: read this before quoting a number to anyone outside the team.

### What a fixture contains

- `fixture.json`: the id, the source PID, the researcher question, tags, the judge model,
  and optional per-fixture `caps` and `blocked_tools` (§3.1)
- `starting-research.json`: the research objective, in the old project format; a lite run
  reads only its subject ID (§3.2)
- `starting-tree.gedcomx.json`: the snapshot with the answer removed, which the person tools
  answer from in a lite run (§3.3)
- `expected-findings.json`: what a good answer recovers, derived from the diff between the
  original tree and the stripped starting tree (§3.4)
- On the FamilySearch-sourced path (from a PID), the full original
  `unstripped-tree.gedcomx.json`, from which the starting tree is derived. It is the answer
  key and never reaches a run (§2).
- A README with human notes (PID, what was removed, why)

### What a fixture does not contain

- Mocked MCP responses. Apart from the starting tree, every tool call in a run reaches live
  FamilySearch and the other live services.
- A rubric or a human-judged proof grade. Grading is recall, from the reply.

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
  provided-documents/            (optional; a lite run does not read it, see below)
```

Slug convention: `<surname>-<topic>-<year>` where helpful, but any
short descriptive kebab-case is fine. Slugs are also the test ID.

`unstripped-tree.gedcomx.json` is the committed snapshot of the
well-researched tree, taken **once** at authoring time. It exists on
the FamilySearch-sourced authoring path (from a PID) and lets
`starting-tree.gedcomx.json` be *derived*
rather than hand-transcribed: re-strip a different subset and the
starting tree is rebuilt deterministically. It is absent on the
PID-less path (`/author-e2e-fixture` from a research document), where the
starting tree is constructed from the document and there is nothing to strip.

**It is the answer key.** Neither it nor `expected-findings.json` reaches a
lite run: the session's working folder is an empty temporary folder, and the
model holds no built-in file tool (§17.2, §17.3), so nothing in the fixture's
folder is in reach. `test_lite_options_carry_no_plugin_and_no_builtin_tools`
and `test_a_run_with_skills_still_refuses_every_other_builtin` guard the tool
side.

`provided-documents/` holds external evidence the old stack's runs handed the
agent (§6.2 at the `old-server` tag). A lite run gives the model no documents,
so a finding only such a document supports cannot be recovered in one.

The snapshot is never refreshed in place. FamilySearch is a mutable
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
    "judge": "claude-haiku-4-5-20251001"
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
| `researcher_question` | string | yes | Natural-language question that becomes the lite run's prompt (§17.2) |
| `tags` | object | yes | See §4 |
| `model.agent` | string | no | Not read. A lite run uses `claude-opus-5-5` unless `AGENT_MODEL` overrides it (§17.2). Older fixtures keep the field because `fixture.json` is part of the grading digest (§7.4); new fixtures omit it |
| `model.judge` | string | yes | Pinned judge model. A lite run's reply judge uses it too (§17.4) |
| `difficulty` | string | no | `easy` / `medium` / `hard` — author's estimate |
| `notes` | string | no | Free-form authoring notes |
| `blocked_tools` | array of strings | no | Extra MCP tools (bare advertised names, e.g. `"wiki_search"`) refused in this fixture's runs, on top of the tools §17.3 refuses in every lite run. For a fixture whose ground truth a legitimate research tool can surface directly: the canonical case is a fixture built from a public FamilySearch Wiki case-study article that names the answer, which `wiki_search` would surface during ordinary research. A refused call does not run, and is recorded in `blocked_tree_reads` with `"blocked_by": "fixture"`. Keep the list minimal: refusing a tool the answer does not leak through only handicaps the benchmark. Document the reason in the fixture README |
| `caps` | object | no | Per-fixture stop-condition overrides: any of the six keys `wall_clock_seconds`, `inactivity_seconds`, `progress_stall_seconds`, `tool_calls`, `max_turns`, `max_cost_usd`. Omitted keys inherit the defaults in `FixtureCaps` (`eval/harness/e2e/lite_support.py`), the single source of truth for their values: do not copy them here. How a lite run applies each one, and the label each stop gets, is §17.2. A **new** override gives its reason in the fixture README. An **unrecognised** key inside `caps` is silently ignored: the loader reads the six names above and fills the rest from defaults, and nothing validates the keys inside `caps`, so a typo'd cap looks applied and is not. |


### 3.2 `starting-research.json`

The research objective, in the old project format
(`docs/specs/schemas/research.schema.json`). A lite run reads only
`project.subject_person_ids`, for the FamilySearch ID its prompt names (§17.2). The
authoring linters (`lint_fixture`, `e2e.author validate`) check the whole file, and judge
calibration's avoid guard reads it as an old-stack run's starting state (§3.4.1). At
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
  and `researcher_profile.narration_guidance`, which the old research agent read
  and a lite run does not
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
research question. In a lite run `person_read`, `person_ancestors` and
`person_warnings` answer from this file instead of live Family Tree (§17.3), so
what it holds is what the model learns about the family before it researches.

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
answers on its own. The starting tree carries the subject's attached sources,
which `person_read` returns in a lite run (§3.3), so such a finding measures
reading the tree, not research.
`maria-bracero-marriage`'s f2, her parents, is the worked example: her
attached 1973 death registration names her father, while f1, the
marriage itself, still needs the hint record (lead, 2026-10-20). The
README says so, and lists the record as starting evidence.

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
  hypothesis), and `matched: "false"` when the agent over-claimed it. The
  reply judge applies the same test to the reply: it passes when the reply
  does not assert the candidate (§17.4).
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
checks in `e2e/avoid_guard.py`). It reads a final tree, so only judge
calibration's tree mode applies it, to the tree judge's grades of old-stack runs
(§7.4); a lite run's reply judge grades an `avoid` finding from the reply, with
no guard (§17.4). Which check a finding gets is read from its own shape
(Decision 20 of the conclusion-tree plan):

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
`run_judge` and `run_reply_judge` themselves so a new call site cannot forget it).

The judge emits a `components` array on each finding — one entry per
claim, each with `claim` text, a `kind` (`link` / `detail`) and a
`status` (`supported` / `unsupported` / `contradicted`) marked from the
final tree only (the tree judge) or the reply only (the reply judge, §17.4).
`derive_matched` then rolls up the `link` entries:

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
  summary the next person reads before re-running.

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
`matchPairs` in `packages/engine/mcp-server/src/utils/matcher.ts`, the call
`same_person` and `source_screen` make, so there is no second scoring path to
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
metadata. No report on main reads them, and a lite run neither records nor
prints them, so they never reach a grader (§7.4).

---

## 7. Grading

Two judges grade a run against its fixture's `expected-findings.json`, each with one
committed prompt, and they share the matching rules and the output schema below. The
**reply judge** (`judge.run_reply_judge`, `eval/harness/e2e/judge_reply_prompt.md`) grades
a lite run's final reply (§17.4). The **tree judge** (`judge.run_judge`,
`eval/harness/e2e/judge_prompt.md`) graded the old stack's runs from their final tree; on
main it runs only in judge calibration's default mode, over the committed old-stack grades
(§7.4).

### 7.1 Judge Contract

The tree judge is a single LLM call against `eval/harness/e2e/judge_prompt.md`.
Inputs:

- `researcher_question` (string)
- `expected_findings` (array, from `expected-findings.json`)
- `final_tree` (the agent's final `tree.gedcomx.json`)
- `final_research` (the agent's final `research.json` — only its
  `proof_summaries` are used, for the proof-quality axis)

The tree judge grades **two axes**; the reply judge grades the first alone (§17.4):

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
  the opposite conclusion from the fixture came back `pass`. The reply judge's
  prompt keeps these rules and applies them to what the reply asserts (§17.4).
- **Proof quality (advisory).** Grade the soundness of the agent's
  written proof statement (`proof_summaries`) for the question:
  exhaustiveness of search, conflict resolution, independent
  corroboration vs. single source, and whether the declared `tier`
  matches the evidence. This is a 1–3 score (or `null` when no proof
  summary exists). It **never gates the verdict** — recall is the
  objective axis, proof quality the subjective one, and we do not let
  the shakier signal flip the firmer one.

**Judge model.** A run is graded by its fixture's `model.judge`, and every
committed fixture pins `claude-haiku-4-5-20251001`, so that is the judge of
every lite run. `judge.DEFAULT_JUDGE_MODEL` (`claude-opus-4-8`) applies to a
fixture that pins none, and to judge calibration: `calibrate_judge` grades with
its `--model`, else that default, never with a fixture's pin. So the agreement
calibration reports (§7.4), and the noise floor in §7.3, describe
`claude-opus-4-8`, not the judge the runs use.

**Output is structured and fail-loud.** The judge model is constrained
to the §7.2 schema via the Messages API structured-output format, so the
response is valid JSON by construction. The harness then validates the
required keys and **raises rather than coerces** on any violation — there
is no best-effort fallback that could let a malformed verdict "parse"
into a silently wrong result.

**For the tree judge, the tree is the deliverable.** If the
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
| `components[]` | The claims the finding makes, each `kind` (`link`/`detail`) and `status` (`supported`/`unsupported`/`contradicted`), marked from the tree or, by the reply judge, the reply. Only `link` entries score; a date the finding requires is tagged `link` (§3.4.2) |
| `matched_model` | Present only when derivation overrode the judge: the label the model originally emitted |
| `agent_evidence` | Pointer into `final_tree` showing where the match was found (free text) |
| `recall_required` | Fraction of `required: true` findings that matched (treat `partial` as 0.5). **Derived by the harness** from `per_finding` on every graded run (`_recall(required_only=True)`), not taken from the judge — see below |
| `recall_total` | Fraction across all findings. **Derived by the harness** the same way (`_recall(required_only=False)`) — see below |
| `verdict` | `pass` if all required matched; `partial` if some required matched (or matched/partial); `fail` if none. **Derived by the harness** from `per_finding` (`derive_verdict`), not taken from the judge — see below |
| `rationale` | Free-text summary |

`proof_quality` is the tree judge's alone; the reply judge's output omits it.

Old-stack run logs also carry a fourth verdict, **`skipped`**, written by the
harness when the judge never ran (no final tree, or the judge was turned off). It
is not a grade, and the old-stack grading gate exempts it (§14). A lite run the
judge did not grade carries no `judge` output and a `judge_error`, and ends
ungraded (§17).

When the §3.4.1 avoid-guard fires (tree judge only), the persisted `judge_output`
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
before this derivation was added are not rewritten, so some of them carry a
verdict the deterministic layer disagrees with.

### 7.3 Variance and Calibration

Single run per test. Pass rates will jitter run-to-run from LLM
non-determinism; do not over-interpret small deltas in aggregate
trends.

Two variance sources hide behind that sentence. The **agent run** is the
dominant one — long-horizon research against live FamilySearch, different
every time. The **judge** contributes separately, and is the one we can
actually measure, because `calibrate_judge` replays fixed recorded inputs
(an old-stack run's committed `final-tree` / `final-research` siblings, or a lite
run's `.final-reply.md`), so anything that moves between two sweeps is the judge
alone. The figures below measured the tree judge.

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

**The e2e judge is not temperature-pinned.** `judge.py` sends no `temperature`.
For `claude-opus-4-8`, the calibration default, it cannot: sampling parameters are
removed on the Opus 4.7/4.8 family, and sending `temperature` returns a 400
(`` `temperature` is deprecated for this model ``). The measurement above is why that
is not worth working around: 1 point of judge self-inconsistency sits an order of
magnitude below the ~20 points of human inter-rater disagreement the ≥80% target is
itself set to approximate (`calibrate_judge.py::PER_FINDING_TARGET`), on exactly the
borderline calls where humans disagree with each other too. The judge the runs use,
`claude-haiku-4-5-20251001` (§7.1), would accept `temperature` and is sent none
either; its run-to-run noise is unmeasured.

### 7.4 Judge calibration

The verdict on every run comes from one judge call. Before trusting those
verdicts, establish how often the judge agrees with a human — **offline and
cheaply**, separately from running e2e tests (this loop runs only when the judge
prompt or model changes, not per run).

A human grade is a per-run annotation committed **beside the run log it grades**:
`eval/runlogs/e2e-lite/<slug>/run-<ts>.ann.json` for a lite run,
`eval/runlogs/e2e/<slug>/run-<ts>.ann.json` for an old-stack one:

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
| `proof_quality_score` | no | Advisory axis, old-stack runs only: `1` / `2` / `3` / `null`. `null` or absent is still a *complete* grade. A lite grade has none: a lite run writes no proof. |
| `notes` | no | Sparse `{finding_id: text}` map, surfaced on that finding's disagreement line. |
| `annotator` | no | Provenance; git blame on the committed file is the fallback. |
| `findings_hash` | no | sha256 of the normalized `expected-findings.json` this grade was produced against, so a later edit to a finding's body cannot silently invalidate the grade while its id stays put. Written by `/grade-e2e-run`'s stamp step, never by hand. Absent on annotations graded before the check — those are included and graded, but reported unverifiable. |
| `blind_bundle_digest` | no (old stack), yes (lite) | sha256 of the normalized content of the files the blind grader reads, stamped by `/grade-e2e-run`, never by hand. For an old-stack run, 4 files (`expected-findings.json`, `fixture.json`, `final-tree.gedcomx.json`, `final-research.json`); an absent stamp there is grandfathered, included and graded but reported unverifiable. For a lite run, `expected-findings.json`, `fixture.json` and the `.final-reply.md` (§17.5); calibration refuses a lite grade without it. `findings_hash` catches edits to expected-findings only; this catches edits to any of them, except `fixture.json`'s top-level `hint`, which it ignores (§3.6.2). |

There is **no `verdict` field** — the per-run verdict is derived from `per_finding`
+ the findings' `required` flags by the §7.2 rule.

Four integrity rules make the agreement number trustworthy:

- **Never auto-created.** A run does not emit an annotation; a human grades it
  with the `/grade-e2e-run` skill (which reads the fixture and the run's reply, or an
  old-stack run's two `final-*` siblings, writes the `.ann.json`, and self-checks
  it before commit).
- **Graded blind.** The grade flow reads the fixture and the run's reply (a lite
  run) or its two `final-*` siblings (an old-stack run), **never `run-<ts>.json`**
  (where the judge's own labels live), so the human label is independent of the
  judge under test. Blindness is a property of the whole path from run to grade, not
  just of which files the grader opens: the same person usually runs the fixture
  and then grades it, so **the console must not print the grade either**. A lite
  run prints whether it was graded, its tool calls, time, cost and skills, and stops
  there; its exit code says graded (0) or ungraded (1), never pass or fail (§17).
  Old-stack annotations committed before this rule was enforced were drawn with
  the verdict on screen; `calibrate_judge` keeps them, and that bias is accepted.
- **Bundle-provenance stamped.** `/grade-e2e-run` stamps `blind_bundle_digest`,
  a sha256 over the normalized content of the files the blind grader reads (the
  table above lists them for each kind of run). `fixture.json` is hashed
  without its top-level `hint`: that is adjudication metadata, not
  grading input, and a grade made before it existed cannot have been influenced
  by it, so backfilling it leaves the stamp valid. The loader checks
  this digest: a present stamp that no longer matches is a hard error
  (re-grade or delete); an absent stamp is grandfathered (included but reported
  unverifiable) for an old-stack run and an error for a lite one (§17.5). This
  is the wider counterpart to `findings_hash`, which covers only
  `expected-findings.json`.
- **Incomplete never counts.** Any `null` `per_finding` value marks the grade
  unfinished; it is warned about and skipped.

The presence of a *complete* annotation is the selection — there is no separate
calibration-case directory. In its default mode `calibrate_judge` discovers every
`eval/runlogs/e2e/<slug>/run-*.ann.json` and re-runs the tree judge, with the §3.4.1
guard, against each graded run; `--lite` does the same over `eval/runlogs/e2e-lite/`
with the reply judge (§17.5). It reports **per-finding agreement (the ≥80% gate)**,
proof-quality agreement (advisory, old stack only), and a per-slug breakdown. A drifted annotation is a hard error:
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
the run log itself. Grading is **same-PR**: every committed run is graded in the
PR that commits it. The blocking `check-e2e-fixtures` grading gate enforces that
for old-stack runs only (§14); for a lite run it rests on the author.
Contributors run only `/grade-e2e-run`; the **maintainer** runs `make e2e-calibrate`
(`uv run python -m e2e.calibrate_judge`; `--dry-run` lints without API calls)
periodically, and contributors never do.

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
exactly the drift the check exists to catch). The accepted cost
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
data. When a passing test starts failing, first diff the new run's
`tool_calls` against the last passing run's (§17.2) to tell a genuine
model, skill or tool regression from upstream FamilySearch drift before
acting. Diff `response_summary` with its two shapes in mind (§17.2).

---

## 12. Out of Scope (v1)

- Mocking MCP for e2e tests: live calls only
- Grading the soundness of a proof: a lite run is graded on recall from
  its reply (§17.4)
- CI integration of the *live run*: e2e runs are too expensive to gate
  PRs. (Cheap artifact checks run in CI: a blocking grading gate and a
  blocking credential gate; fixture validity is a non-CI authoring
  practice, see §14.)
- Multi-run statistical scoring (N=3) for a fixture: single run, accepted
  noise. (A skill case runs three times an arm, §18.)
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
| `docs/comparison-testing-guide.md` | The comparison round, and "Adding or improving a skill": how a skill and its cases (§18) are written |
| `docs/specs/schemas/research.schema.json` | Defines the shape of `starting-research.json` |
| `simplified-gedcomx-spec.md` | Defines the shape of `starting-tree.gedcomx.json` |
| `eval/CLAUDE.md` | Eval-framework conventions; this spec is the e2e layer |

The conclusion-tree plan that §3.4.1 cites (its Decision 20) was deleted from main;
`docs/old-server.md`, "Every other doc deleted here", says where it is.

---

## 14. Fixture Validity (recommended, not CI-gated)

A fixture that no run can solve is worthless: every failure is a false
negative on capability. Stripping completeness (the linter, Step 3 of the
testing guide) proves the answer *isn't already in the starting tree*, but not
that it is *recoverable from live FamilySearch*. The only thing that proves
recoverability is a real run that recovered the findings.

**Standard: a fixture is not *validated* until at least one committed run
passed it**: a lite run under `eval/runlogs/e2e-lite/<slug>/` whose committed grade
(`run-<ts>.ann.json`) derives `pass` by §7.2's rule, or an old-stack run log under
`eval/runlogs/e2e/<slug>/` whose verdict is `pass`. A lite run keys on the human grade,
not on `judge.verdict`, because nothing checks the reply judge's labels (§17.4). Validity is a claim about the *fixture* (is this answer
recoverable from live FamilySearch?), so it keys on recall alone. A lite pass shows
the answer recoverable with the live tree's copy of it hidden (§17.3). Read an
old-stack log's verdict through `e2e.result.axes_from_runlog`: in logs written
before that harness split its compliance axis from its verdict, a guardrail bypass
overwrote the stored `verdict` with `fail`, and some of those runs are
genealogically `pass`.

For a
fixture that is *entirely* negative findings (`polarity: "avoid"`),
"pass" still means the run behaved correctly (it declined the wrong
candidates), so the same standard holds. This is the bar for a fixture to
count as solvable; it is a **recommended authoring practice, not a CI
merge blocker**, so a draft fixture can land with its validity run still
owed.

It is a **documentation requirement**, not a CI check: the author runs the
fixture for real and commits, alongside it, a run and the grade that passes it (the
testing guide's Step 9). PID-less fixtures authored without FamilySearch
access (`author-e2e-fixture`'s PID-less path) can only be validated later on
an FS-enabled host, and land unvalidated in the meantime. CI does **not**
flag an unvalidated fixture. An earlier advisory `check-e2e-fixtures`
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

## 17. Lite runs

A lite run asks an autonomous fixture's question of Opus 5.5 holding the
genealogy MCP server and the skills of the skills-only plugin
(`packages/engine/plugin`, `genealogy-skills`): no agents, no plugin hooks, no project
(no `research.json`, no `tree.gedcomx.json`), one turn. `SKILLS=0` runs the same test
without the skills, so one command gives each side of "with and without" a skill. It is graded from the
model's final reply, not from a tree. It measures the MCP-lite product, where the
model brings the method and the server only answers.

`make e2e-lite-run TEST=<slug> [DENY=<tool>,<tool>] [SKILLS=0] [DRY_RUN=1]` runs
`e2e.run_lite`, which takes the fixture loader, the caps, the sleep detector and the
run-log helpers from `e2e/lite_support.py`. `DRY_RUN=1` prints what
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

The run logs are a **sibling** of `eval/runlogs/e2e/`, never inside it: what reads
that tree takes every run there for an old-stack run. There the
`check-e2e-fixtures` grading gate would pass a lite run unread, as a treeless run, and
CI's annotation validation and calibration's default mode would reject its grade, which
has no final tree to read (§7.4). "Beside the last old-stack run" means a comparison table in a PR body, not
the same directory. Old-stack runs are made from a worktree at the
`old-server` tag; main serves only the lite tool list.

### 17.2 How the run runs

- **The prompt** is the fixture's `researcher_question`, then
  `The subject's FamilySearch ID is <id>.`, where the ID is the first FamilySearch ID
  in the starting research's `subject_person_ids`, else `source_pid` when that is a
  real ID. A fixture can snapshot a relative (`broyles-siblings` snapshots the father
  to ask about his son), and a tree ID such as `I1` is never a FamilySearch ID.
  Nothing else: no skill command, no method, no instruction to read the person
  first. A fixture with neither (a `PID-TODO` placeholder and a tree-ID subject) gets
  the question alone.
- **The session** (`build_lite_options`): an empty temporary workspace,
  `setting_sources=[]`, `tools=[]` (no built-in tools; `Skill` alone in a run that
  loads skills, next bullet) and the built-ins named again in `disallowed_tools`, the
  genealogy server as every run spawns it, tool search off unless asked for (two bullets down), the model `claude-opus-5-5` unless overridden, and effort left to the CLI.
  The only hook is the run's PreToolUse hook: no relay, routing or sources note.
  Tool search is off unless the run asks for it: `ToolSearch` is a built-in, and the
  run holds it only then. The old stack ran with tool search on, so a lite run's cost
  and time differ from an old-stack run's on that axis as well as on the model and the
  plugin.
- **Tool search.** `TOOL_SEARCH=1` (`--tool-search`) sets `ENABLE_TOOL_SEARCH` to
  `true`, adds `ToolSearch` to `tools=` and takes it off `disallowed_tools`. The
  server's tools are then deferred, as in Claude Desktop, except `record_read` and
  `user_tree_note`, which the server marks to load up front; Claude Desktop ignores
  that mark. The hook lets a `ToolSearch` call through and counts it toward the
  tool-call cap. Three `ToolSearch` calls that find no tool, before the run's first
  genealogy call, end `mcp_unavailable` (`mcp_health.tool_search_miss_streak`; a
  search that finds some other tool does not reset the count): the server's tools never
  reached the session. `--grade-run` takes no `--tool-search`.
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
- **One turn.** The prompt is the only message: no continue nudges, and no resume
  after a stall.
- **Caps** are the fixture's (§3.1), with `FixtureCaps`' defaults for any it does not
  set; most fixtures set none. Each cap's stop and label are in "Caps and stops" below.
- **At session start**, a session that lists any tool that is not a genealogy
  server tool ends `lite_tool_surface`: the options did not bind. So does a genealogy
  tool the lite list (`manifest.json`, which equals the server's list) does not hold,
  listed at session start or called later: a stale build, or a server entry pointed
  at the old stack, still serves `project_create`. `Skill` is one exception, in a
  run that loads skills and only there, and `ToolSearch` the other, in a run with tool
  search on and only there. A run that loads skills ends `skills_unavailable` when the
  session reports a plugin that failed to load (`plugin_errors`), or does not list one
  of the run's skills: otherwise a plugin that failed to load would produce a "with
  skills" run with no skill in it. A genealogy server that is unavailable before the
  run's first tool call ends `mcp_unavailable`: the init message reports the
  `genealogy` server `failed`, `needs-auth` or `disabled`, or does not list it
  (`mcp_health.classify_server_status`). A `pending` server is not an abort, because a
  healthy one still reads `pending` when the init message arrives.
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
  `ANTHROPIC_API_KEY` or one the API rejects (the judge's, checked with a one-token
  call, `harness.auth.verify_judge_key`), a server that is still the old stack, and a server build with no starting-tree
  switch (no `utils/tree-fixture.js` beside its entry, or a `tools/person-read.js` or
  `tools/person-ancestors.js` that does not import it). While the server
  serves `project_create` (the lite server drops it), a run could create a project from
  live Family Tree, with the stripped answer in it, and a build with no switch answers
  the person tools from live Family Tree, so on either only `DRY_RUN=1` runs. A dry
  run still needs a Claude sign-in, since it builds the session's options.
- **The log** records the model (`agent_model`), `effort_level`, `max_budget_usd`,
  `denied_tools`, `fixture_blocked_tools`, `tree_fixture`, `tree_fixture_changes`,
  `user_tree_name`, `user_tree_cleanup`, `tool_search` (the switch),
  `search_reminder` (whether the server build's answers carry the search reminder, read
  from its `utils/note-reminder.js`; `null` when that file is missing or does not say),
  the prompt, the engine commit, the final
  reply and the judge's output, and three fields on the skills: `skills_enabled` (the
  switch), `skills_offered` (the plugin's skills in the list the session gave at its
  start, not a listing of the folder, which says nothing about what bound) and
  `skills_loaded` (each of the run's skills a `Skill` call named whose result came back
  without an error). A pass in a run where the skill never loaded says nothing about
  the skill. These sit beside `tool_calls`, `narration`, `usage`, `aborted_reason`,
  `blocked_tree_reads` and `blocked_context_calls` (the first two are below, the refused
  calls in §17.3). Time is
  `usage.duration_ms` (and `usage.wall_clock_seconds`, with the other clock fields
  below), the tool-call count is `len(tool_calls)`, and cost is
  `usage.total_cost_usd`, the CLI's own figure at the run's model. A comparison uses
  `total_cost_usd` on both sides, and a run without it (one a cap or the clock cut off
  before its final result) is unpriced. On recent old-stack runs `total_cost_usd` is
  the CLI's per-model total including subagents. A lite log carries no
  `whole_run_cost_usd_estimated`: that field prices every token at Sonnet 4.6's rate
  (`pricing.estimate_cost_usd`), and on recent old-stack runs it is often empty or high.

**Caps and stops.** A cap ends the run, and nothing resumes it: the run is one turn.

| Cap (`caps.*`) | Enforced by | `aborted_reason` |
|---|---|---|
| `tool_calls` | the run's PreToolUse hook | `max_tool_calls` |
| `max_turns` | the CLI | `max_turns` |
| `wall_clock_seconds`, active time | the runner | `max_wall_clock_seconds` |
| `inactivity_seconds`: no SDK message at all | the runner | `sdk_stream_silence` |
| `progress_stall_seconds`: no assistant text, tool call or tool result, while the stream stays alive | the runner | `no_progress_stall` |
| `max_cost_usd` | nothing: a label | `cost_cap` |

`max_cost_usd` stops nothing: a run whose cost passes it is labelled `cost_cap` and still
graded. `MAX_BUDGET_USD` (`--max-budget-usd`) makes a hard stop instead, passed as the
CLI's own `max_budget_usd`, and a run it stops is labelled `cost_cap` too. An exception in
the SDK or the runner is `error`. A capped run is graded when it has a reply (§17.4); only
`host_slept` never is. A run that a cap or the clock cuts off before its final result
keeps the token usage the stream reported (`usage.usage_source` is `"streamed_fallback"`,
otherwise `"result_message"`). It has no `usage.total_cost_usd`, and carries
`usage.total_cost_usd_estimated` instead: every token at the one flat rate
`pricing.estimate_cost_usd` uses, an approximation its name says.

**Clocks and host sleep.** The wall-clock cap and the inactivity and progress timers run
on `time.monotonic()`. On macOS and Linux it does not advance while the machine sleeps;
on Windows it does, through Modern Standby, so a sleep counts against the caps. A
heartbeat ticks every 5 seconds while the run streams, and a gap between ticks of more
than 60 seconds is sleep the clock counted: `gap - 5` seconds of it go into
`usage.counted_sleep_seconds`. A run stopped `max_wall_clock_seconds`,
`sdk_stream_silence` or `no_progress_stall` whose heartbeat counted at least
`caps.inactivity_seconds` of sleep is relabelled `host_slept` and left ungraded: the cap
measured the power settings, not the run. The log's clock fields are
`usage.real_clock_seconds` (elapsed `time.time()`), `usage.slept_seconds` (real time less
monotonic time, plus the counted sleep: about the time asleep on any platform) and
`usage.wall_clock_seconds` (monotonic time less the counted sleep: active time on any
platform). A sleep outside the stream, during the judge call, is not detected. How to
keep a machine awake: `eval/README.md`, "Keep the machine awake during a run".

**The log's entries.** Each `tool_calls[]` entry carries `tool` (the session's name for
it), `args`, `thread` (`main`, or `sub` for a subagent's call), `response_summary`,
`is_error` (the result came back marked as an error) and `result_chars` (the result's
full length, which a summary may cut). `response_summary` is the result whole when it
fits in 500 characters, and otherwise a summary by key: every key kept, a long list cut
to its length and a sample, a long string to 500 characters with a marker, and the whole
held to 4,000. A response holding `build_external_search_url`'s `url`
(`_RUNLOG_EXEMPT_KEYS`) keeps that value whole and skips the 4,000 cap. So it has two
shapes. Under the limit it is the raw MCP envelope, where the
tool's answer is an escaped string; over it, the answer is unwrapped and its keys are real
JSON keys. A call whose answer crosses the limit between two runs shows a diff that is
only the shape, and a grep for a quoted key misses the escaped form: grep the bare name.
Each `narration[]` entry is `{tool_calls_before, kind, text}`, with `thread` on every
kind but `blocked`: `tool_calls_before` counts the calls before it, so the two lists replay as one trace, and `kind` is
`assistant`, `api_error` (an API failure the CLI reports as an assistant message, §17.4)
or `blocked` (a refused call and the reason the model was shown).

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
today. `user_tree_read` alone reads live, because its people are in the run's own user
tree (below). The runner starts the genealogy server with `HOME` and `USERPROFILE` set to a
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
behind. FamilySearch's selected tree is per sign-in and every run copies the same one,
so a lite e2e run runs alone: it refuses to start while any other lite run holds its
lock, and a skill case refuses while an e2e run does (an e2e run's folder is named
`lite-home-tree-*` from the start). One sign-in runs lite e2e runs on one machine at a
time, and nothing else uses that sign-in while one runs: not the `.mcpb` in Claude
Desktop, which reads the same `tokens.json`, so a save there could land in the run's
tree or the run's in the operator's `AI Research`. The log names the tree in `tree_fixture`. A build without the
switch is refused before the run, and a person tool answering with someone outside the
starting tree ends the run unwritten (§17.2).

The six user-tree tools (`user_tree_find`, `user_tree_read`, `user_tree_copy`,
`user_tree_save`, `user_tree_note` and `user_tree_merge`) are on, so each log shows
whether the model saved and kept notes. They never touch the operator's own
`AI Research` tree: the run's `config.json` names a tree of the run's own
(`userTreeName`: `AI Research lite `, a tag from the host's name, and the settings
folder's name), which every user-tree tool finds and creates instead. The run deletes
that tree's group first thing on exit, while it still holds its lock
(`dev/lite-tree-groups.ts`, run with the run's own sign-in; it refuses any name not a
lite run's), and each e2e run first deletes this host's lite trees whose folder is gone
or whose lock no run holds. A delete that fails is named on stderr and retried by the
next run. The log records the name in `user_tree_name` and the delete in
`user_tree_cleanup`. A build that does not read `userTreeName` is refused before the
run. `DENY=` can still refuse any of the six.

`DENY=<tool>,<tool>` refuses more tools for one run, by bare name, on top of these;
a name that is not a bare tool name, or one the server does not serve, is refused
before anything runs. The fixture's own `blocked_tools` still apply (§3.1). Every
refused call is recorded in `blocked_tree_reads` (`blocked_by: "lite"` for the
answer-hiding tools above, `"deny"` for a `DENY=` tool, `"fixture"` for the
fixture's own), and the run
log lists them all (`denied_tools`, `fixture_blocked_tools`). A tool refused for
hiding the answer is told so and pointed at the record tools the run still allows; a
`DENY=` tool is told only that it is not available in this run.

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
scans an old-stack one. Its grading gate and annotation validation read only
`eval/runlogs/e2e/`: a lite run has no tree.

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
| Runs | three for each case in each arm (`RUNS`), three in flight at once; a case refuses to start (exit 2) while a lite e2e run is going (§17.3) |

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
