# Eval Framework

Systematic evaluation of Cowork Genealogy skills through automated testing with human verification. This file is the agent-facing conventions doc for working inside `eval/`. For the human-facing quick-start, see `eval/README.md`. For run-log naming and retention, see "Run log naming" below. For the per-PR cadence and team workflow, see `docs/per-pr-review-workflow.md`.

> **TEST-AUTHORING POLICY (standing, not a stage): a test FILE's `runs_per_test` is always 1.**
> When creating or updating ANY unit test, do **not** set `runs_per_test` above 1 —
> omit the field (it defaults to 1) or set it to `1`. Multi-run tests make the
> suite painfully slow (each run is a full skill execution **plus** a judge LLM
> call). The JSON Schema pins `maximum: 1` to enforce this on test files, and that
> pin is not scheduled to be lifted. What the pin does **not** do is stop an
> operator from repeating a run on demand: `run_tests.py --runs-per-test N`
> overrides the loaded value at the CLI (the file stays 1), which runs each test N
> times so the per-test `flaky` flag can fire and drives the "Variance: runs per
> test" aggregation in `unit-test-spec.md`. Any `N > 1` run is non-releasable — it
> writes a `scratch_<ts>.json`, never a committed run log. The only multi-run
> entry a committed log carries is a **fail-retry** (below).
>
> **A flaky test is a defect to diagnose and fix, never something the `flaky` flag
> excuses.** A releasable suite run re-runs a test whose run failed up to three
> times and keeps every run (`orchestrator.FAIL_RETRIES`): three passing retries
> make it a pass, any failed retry keeps it a fail. That keeps one flake from
> blocking an unrelated PR; it is not the fix. The entry keeps `flaky: true`, and
> `make eval-health` lists every test below the 95% bar whose newest first run is
> also non-pass (the others appear under PASSED ON THE NEWEST LOG), so it gets its own issue.
> To check a suspect test yourself: `run_tests.py --test <id> --runs-per-test 3
> --runlogs-root <tmp>`, read `flaky` / `per_run_outcomes` off the scratch log, and
> fix whatever differs.

## Directory Layout

```
eval/
  CLAUDE.md              This file (agent conventions)
  README.md              Human-facing quick-start
  Setup.bat              One-time Windows setup (uv, npm, API key)
  Start.bat              Launch the Next.js CRUD UI
  RunTests.bat           Execute the Python test harness
  GateSkill.bat          Gate a candidate SKILL.md edit against its pre-edit baseline
  OptimizeSkill.bat      Tune a skill's description (the vendored triggering optimizer)
  app/                   Next.js CRUD UI (test authoring + annotation + comparison)
  skills/                Test-only skills: staged for their own suite, never shipped
  harness/               Python test runner (Claude Agent SDK)
    harness/             Implementation modules (snapshot, versioning, runlog, …)
    scripts/             GH-action helpers (check_runlogs.py)
    validators/          Per-skill deterministic validators
    tests/               The harness's own unit + e2e tests
    run_tests.py         CLI entry point
  fixtures/
    scenarios/           Shared project state fixtures (research.json + tree.gedcomx.json + README.md + judge-brief.md)
    mcp/                 Mocked MCP tool response fixtures
  tests/                 Test definitions (version-controlled source of truth)
    e2e/                 GPS proof statement tests (each in its own directory)
    unit/
      <skill-name>/      One directory per skill (matches packages/engine/plugin/skills/)
        rubric.md        Skill-specific grading dimensions
        *.json           Genealogist-written test files
  runlogs/               Generated test output + human annotations
    unit/
      <skill-name>/      All run logs for the skill live directly here (no model dir)
    optimizer/           Optimizer-pass run logs (excluded from cross-PR comparison)
    e2e/                 GPS proof statement run logs (future)
```

## What Belongs Where

- **`tests/`** — Test case definitions. Source of truth. Always version-controlled. Never generated.
- **`runlogs/unit/<skill>/`** — Generated multi-test envelopes from harness runs, plus their `.ann.json` annotation siblings. One envelope per harness invocation per skill (see "Run log naming" below). Scratch runs are gitignored.
- **`runlogs/optimizer/`** — Description-optimizer and body-optimizer run logs. Excluded from cross-PR comparison and from the GitHub Action checks. Not annotated.
- **`app/`** — The Next.js CRUD app for test authoring, annotation, comparison, activate / delete. Spec: `docs/specs/eval-crud-ui-spec.md`.
- **`harness/`** — The Python test runner that calls the Claude Agent SDK to execute tests and write run log files.
- **`harness/harness/snapshot.py`** — `normalize(path, bytes) → str` + `build_snapshot()`. Cross-platform normalization contract shared with `eval/app/lib/snapshot.ts`; the two implementations must produce byte-identical output (shared test vectors in `tests/unit/test_snapshot.py` and `tests/unit/snapshot.test.ts`).
- **`harness/harness/versioning.py`** — Run-log filename classification + next-version resolution.
- **`harness/scripts/check_runlogs.py`** — Invoked by `.github/workflows/check-runlogs.yml`; enforces the runlog discipline rules (see "GitHub Action rules" below).
- **`harness/provenance_report.py`** — `make provenance-report [SKILL=<name>]`. Offline scan for external identifiers (ARKs, 5+ digit ids) a skill persisted that no fixture, scenario or user message supplied — the mechanical half of the don't-fabricate rule seven skill bodies state in prose. A **report, not a gate**: triage the hits, since a derived value can land there too. Issue #1667.
- **`harness/eval_health_report.py`** — `make eval-health [SKILL=<name>] [WINDOW=20]`. Weekly, run by the lead: unit tests whose first-run fail count in their suite's committed logs (the newest 5 retention keeps) is unlikely at a 95% pass rate, and tests `partial` in at least half of them, each with any open issue naming it. Each first run is scored with its `.ann.json` corrections where the judge scores decide the outcome; a test whose newest first run passed is shown under PASSED ON THE NEWEST LOG instead. Skips retired suites (run logs, no tests). A **report, not a gate**: each test it lists gets its own issue. Issues #3733, #4834.
- **`harness/conflict_verdict_report.py`** — `make conflict-verdicts [SKILL=<name>]`.
  Offline scan for run logs whose own tests reach opposite verdicts on one
  conflict: grouped by `(scenario, conflict id)`, disagreeing on `status` or
  `preferred_assertion_id`. The evidence on file is identical in each, so at most
  one can be right. A **report, not a gate** — which verdict is correct is
  genealogy, and it is also structurally not a validator, since a validator sees
  one run and this compares runs *within* a log. It reads the **effective**
  post-run state (`changed_fields`, else the scenario's starting value); a
  `changed_fields`-only scan reports zero on a corpus that does contradict
  itself. Because every way it can break also prints a cheerful zero, a clean
  scan reports its denominators — groups examined and multi-verdict groups, plus
  every run log it could not read and every scenario whose fixture could not
  supply a fallback. `GROUPS EXAMINED: 0` means the scan proves nothing. An
  unknown `--skill` is an error (exit 2), not an empty clean pass. Issue #1972 V7.
- **`harness/validators/`** — Developer-written Python validators (one `test_*.py` file per skill). Run automatically by the harness after each test execution. Results visible in the CRUD UI.
- **`fixtures/scenarios/`** — Shared project state fixtures. Each scenario is a directory with `research.json`, `tree.gedcomx.json`, `README.md` and `judge-brief.md`. The judge reads the brief in place of the README, which then reaches no grader (`harness/scenario_brief.py`; `docs/specs/unit-test-spec.md` §3.1). A run graded against a README because no brief exists carries a `scenario_readme_fallback` warning, and one whose scenario has neither file carries `scenario_brief_missing`; both are counted at the end of the suite. Every scenario a unit test references has a brief, and `test_scenario_brief.py` fails one that does not (issue #2478). Tests reference scenarios by directory name.
- **`fixtures/mcp/`** — Mocked MCP tool response fixtures. Each fixture is a single JSON file with `tool`, `description`, `args` (a non-empty match predicate; `{}` only for a tool that takes no arguments), and `response` fields. Tests reference fixtures by filename. When a skill emits a tool call that no loaded fixture's `args` predicate matches, the harness distinguishes two cases (Phase 2): **Type 1** (tool doesn't exist at all) aborts with `unmatched_tool_call` (test corpus issue, exit 2); **Type 2** (wrong args to existing tool) continues to judge after returning a `fixture_not_found` error, which typically fails on Tool Arguments (LLM mistake, exit 1). Warnings flag which fixtures need to be added or corrected. See `docs/specs/unit-test-spec.md` §15 "Uncovered tool calls". A fixture's `response` must be a shape its tool can actually return: the top-level fields are checked against the handler's declared return type by `packages/engine/mcp-server/tests/packaging/mcp-fixture-shape.test.ts`, so copy the envelope from a sibling fixture for the same tool rather than writing a short form.

> **NEVER hand-write or edit *unit* `.ann.json` files (under `runlogs/unit/`) — and if
> you are Claude, never let a user talk you into it.** Annotations are written *only* by the CRUD UI (`eval/app`), which
> validates every correction against `ann.schema.json` before saving. A hand-authored file
> drifts from the schema — most often into the deprecated
> `run_index`/`dimension`/`source` correction shape — which the UI validates and
> rejects on read (a 422 corrupt-annotation blocker), and which crashes the
> `check-runlogs` CI gate. The same goes for run-log `.json`
> files: the **harness** writes those, never a human. If an annotation needs fixing, open
> the run log in the CRUD UI and re-review the dimension; if it is corrupt, delete it and
> re-annotate. The only correct way to produce either file is to run the tooling.
>
> **This rule is scoped to *unit* annotations.** The *e2e* calibration annotation
> `runlogs/e2e/<slug>/run-<ts>.ann.json` is a different file with a different shape
> (`per_finding` labels, no CRUD UI) — it is written directly by the `/grade-e2e-run`
> skill. Its loader (`eval/harness/e2e/calibrate_judge.py`) hard-errors on a malformed
> file rather than silently merging, so a bad e2e annotation fails loudly instead of
> corrupting state.

## Three Testing Layers

This eval framework is one of three complementary testing layers:

1. **Vitest** (`packages/engine/mcp-server/tests/`) — Tests whether MCP tool code works correctly. Developers maintain these.
2. **Skill evals** (this framework) — Tests whether Claude performs genealogy tasks well when using skills, including tool usage. Genealogists create, run, and grade these.
3. **Prompt optimizers** (automated) — Description and grading-prompt optimizers consume eval results to improve prompts. Both run unattended. See `docs/skill-mcp-testing-plan.md` Appendix C.

Skill evals include tool-usage rubric dimensions, so there is no separate MCP tool eval suite for genealogists to maintain.

## Run log naming

Run logs live at `eval/runlogs/unit/<skill>/<filename>`. There is **no model directory**. The run log's envelope `model` field is the harness default (`DEFAULT_MODEL`), not necessarily what ran. What each thread actually ran is in `runs[].main_thread.models` and `runs[].subagents[].models` (see "Model Pinning"). The pinned model lives in the suite's own `model:` frontmatter, and activating a run log restores it alongside the rest of the snapshot.

Filenames classify into two kinds:

| Pattern | Kind | Notes |
|---|---|---|
| `v{N}_{YYYY-MM-DD_HH-MM-SS}.json` + matching `.ann.json` | **run log** (`candidate` in the code) | Written by every full `--skill` run. Committed. |
| `scratch_{YYYY-MM-DD_HH-MM-SS}.json` | **scratch** | Partial / `--test` / `--tag` runs. Gitignored. |

A run is **releasable** iff invoked as `--skill <name>` with no `--tag`. Anything else writes a `scratch_` file.

**Run logs over 14 days old are treated as stale**, in both corpora, but the
two reader families handle it differently (`harness/since_window.py`):

- **Aggregating reports FILTER** — `make e2e-corpus`, `make e2e-guardrail-shadow`,
  `make e2e-latency`, `make e2e-skill-episodes`, `make e2e-wiki-failures`, `make e2e-transcribe-failures`, `make e2e-transcription-join`, `make e2e-relay-fidelity`, `make e2e-routing-agreement` tally many runs into one number, so mixing eras corrupts
  it. They window to 14 days and print the window plus how many runs they
  excluded. `SINCE=all` opts back in. (`make e2e-wiki-failures`'s useful horizon
  IS the 14-day default: it classifies calls from `response_summary`, and the e2e
  capture strip below drops that field past 14 days — so `SINCE=all` there mostly
  reports how many older calls are stripped-and-unclassifiable, not more causes.
  `make e2e-transcribe-failures` and `make e2e-transcription-join` read the same
  field and have the same horizon, which is why they print the stripped tally as a
  first-class line. `make e2e-routing-agreement` reads `nextStep` from the same field, so it
  counts stripped `project_context` calls separately rather than scoring them.)
  **One exception inside that list:** `make e2e-guardrail-shadow FEEDBACK_DIR=…`
  reads hosted feedback bundles from outside the repo rather than run logs, so it
  is NOT windowed and prints no window — that corpus is small and hand-collected,
  and a window would discard the sample rather than refresh it. It also ignores
  `TEST`/`WINDOWS`/`SINCE`/`REPLAY`, and says so on stderr (issue #1558).
  **And one aggregating reader outside that list defaults the other way:**
  `make e2e-writer-attribution` reads the whole corpus, because it answers a
  structural question — does the ownership manifest name the writers that exist —
  rather than tallying a rate. A gap does not become untrue by ageing, and a
  window reads a strict subset of the same pairs as "fewer gaps". `SINCE=14` for
  the house window. `make replay-sizes` is not windowed either: it compares two
  engine builds on the same fixed inputs, so mixing eras cannot corrupt it, and
  its inputs — runs carrying `tool_calls[].result_chars` — all postdate the
  2026-08-23 strip fix, so a stripped one still replays intact.
  `make replay-collapse` is not windowed for the same reason, but it reads one
  thing the strip removes: each walk call's recorded `count`. A stripped run's
  walks therefore report `unverifiable` (and if every walk is, it exits 2) —
  it fails loudly, never falsely. Its `plural-id` rule reports two more
  statuses: `collapsed-empty`, a walk whose every call answered 0 (passes only
  on `count: 0` with an all-zero `countById`), and `unfaithful`, a walk whose
  replayed count misses the recorded one, by cause — `source-id-unstamped`
  (the replay does not model the server-side `source_id` stamp; allowed, and
  it recurs in new runs) or `ledger-missing-writes` (allowed only for the
  groups pinned in `KNOWN_LEDGER_GAPS`). Any other unfaithful group is exit 3.
- **Per-skill reports FLAG** — `make eval-timings`, `make skill-latency`, `make judge-report` show
  the newest 1–2 run logs per skill, so there is no sample to narrow: a date
  cut would delete the *skill*, hiding that it needs a re-run. They show every
  row, mark stale ones, sort them last, and name them in a summary line.
  `SINCE=N` filters on demand.

This is a *query* window and deletes nothing. **Unit** retention is keyed on
rank, not age, for the reason in the next paragraph; **e2e** retention is keyed
on age and strips rather than deletes (see "E2e capture strip" below).

**Retention: the harness keeps the newest 5 run logs per skill.** `write_run_log` prunes older ones — with their `.ann.json` siblings — on every write (`harness/runlog.py::prune_old_candidates`, K in `versioning.DEFAULT_KEEP_CANDIDATES`). So a harness run produces deletions alongside the new run log; commit them. Nothing is kept forever, a skill's newest run log is never pruned (so this cannot move what rule 2 gates on), and scratch/partial logs are untouched. Pruning at the writer is what keeps the cap holding; rule 7 only rejects a deletion the prune would not have made. `make prune-runlogs PRUNE=1` is the catch-up sweep, not part of the normal loop.

**E2e capture strip: `response_summary` is dropped past 14 days.**
`make prune-runlogs STRIP=1` (`scripts/prune_runlogs.py --strip-e2e-captures`)
rewrites every `eval/runlogs/e2e/<slug>/run-<ts>.json` older than the window,
dropping `response_summary` from each `tool_calls` entry and keeping
`tool` / `args` / `is_error`. It marks each file `captures_stripped: true`, so a
re-sweep is a no-op and a summary-less run is distinguishable from a reclaimed
one. Idempotent; a run inside the window is left byte-identical.

Age is the right key here and rank is not, which is the opposite of the unit
rule above: `RUNLOG_PATH_RE` in `scripts/check_runlogs.py` matches
`eval/runlogs/unit/` only, so no e2e rule keys off "the latest run log per
fixture" and there is no per-fixture invariant an age cut could break — 27 of
105 e2e fixtures already carry zero committed run logs with nothing failing.
Matching the retention key to the reader window is the point.

Two things it never touches. The **calibration triple** —
`run-<ts>.ann.json`, `run-<ts>.final-tree.gedcomx.json`,
`run-<ts>.final-research.json` — is kept forever at any age, because
`e2e/calibrate_judge.py` hard-errors without the tree sibling and reads
`run-<ts>.json` never. The exceptions so far are fixtures whose starting tree
was corrected by hand: `thomas-hanrahan-marriage` (lead rulings on #4444,
2026-11-27 and 2026-11-30, which also changed its research question) and those
corrected under issue #4899. Their runs on the old tree or question were removed
with the change, since they were graded against findings the fixture no longer
has. And the four `william-ferber-origins` runs in
`E2E_STRIP_EXEMPT`, which are the sole calibration evidence for the ToolSearch
abort backstop: `tests/unit/test_e2e_mcp_health.py` replays them through the
real detector, which matches a marker *inside* `response_summary`. Stripping
those would fail three tests loudly and silently vacate the healthy-run
control, so that test asserts the exemption set still covers what it pins.

The harness picks the next filename per `eval/harness/harness/versioning.py::next_filename_for`:
1. Scan the skill dir for the highest version among its `v{N}_<ts>.json` run logs (call it N).
2. Next is `v{N}_<ts>.json`; the version does not increment.
3. If no run log exists: `v1_<ts>.json`.

Run logs sort by `(version, timestamp)`.

Same-second collisions raise `RunlogCollisionError` rather than overwriting.

### Format details

- **Run-log envelope** — schema at `docs/specs/schemas/run-log.schema.json` (v3; mirror at `packages/schema/schemas/run-log.schema.json` — edit both). One envelope per harness invocation per skill, containing `tests[]` (per-test entries), the `snapshot` of every skill-side file used, and metadata (`version`, `releasable` — true for a full-suite run, the one kind committed — `invocation`, `judge_prompt_hash`, `instrument`, …). On a direct-agent run it also carries `agent_returns` (`[{subagent_type, text, is_error?}]`) — the agent's OWN return, as distinct from `text_response`, which on that arm is the main-thread dispatcher's relay of it. Reply-shape grading reads the former; see `unit-test-spec.md` §5.2.1. Per-run **timing instrumentation** (all optional, so historical logs still validate): `duration_api_ms` (SDK API time — `duration_ms − duration_api_ms` ≈ local/stall overhead), `num_turns`, `judge.duration_ms`, `skill_attempts` (>1 = transient-stall retries), and `started_at`/`ended_at` epoch brackets. Per-run **busiest-moment capture** (optional): `subagents` + `subagent_capture_status` and `main_thread` — each thread's tallest single read, its compactions and its models (`unit-test-spec.md`, run-entry fields). Every harness run also writes a readable `.txt` of its log into that skill's `reports/` folder (gitignored, regenerable; `make unit-report [SKILL=<name>]` backfills older logs). A report lives exactly as long as its run log, so the keep-newest-5 prune removes both. Totals additionally carry `wall_clock_ms` (true makespan `max(ended)−min(started)`, vs the summed `duration_ms`) plus summed `duration_api_ms`/`judge_duration_ms`/`num_turns`. The harness prints a "Timing breakdown" from these at the end of every run.
- **Annotation** — schema at `docs/specs/schemas/ann.schema.json`. **Sparse**: corrections entries exist only for dimensions the annotator has explicitly reviewed. Missing entries = not reviewed (NOT the same as "agreed"). The CRUD UI's "Agree with all" button creates entries with `corrected_score == llm_score`, marking them reviewed. Schema fields: `run_log` (filename), `annotator` (team identifier), `corrections[]` with per-dimension `llm_score` / `corrected_score` (1–3, or `null` for N/A) / optional `comment`.

The "active" run log for a skill is the newest releasable run log whose snapshot matches the working tree (compared via `normalize()`). The CRUD UI computes this lazily on the per-skill page (`detectActiveRunLog` in `lib/fs/runlogs.ts`).

## Grading Scale

Per-dimension scores: **`3` = pass, `2` = partial, `1` = fail, `null` = N/A.** The semantic labels live in the judge prompt and in each dimension's `**pass:** / **partial:** / **fail:**` bullets in `rubric.md`; the data field is just the integer (or null). Any **rubric** dimension may be `null` when the fixture never created the situation it grades (e.g. `check-warnings`' Actionability on a clean project). Among **base** dimensions the **judge** may emit `null` only on **Tool Arguments**, and only when a test made zero MCP tool calls — `judge.py`'s `_NULLABLE_BASE_DIMENSIONS` enforces that, and a null `Correctness` from the judge still raises `JudgeError`. The **harness** may coerce one afterwards: on a correctly-routed negative test it rewrites a Correctness/Completeness `1` to `null`, because the transcript was usually truncated at the hand-off (`coerced_routing_negative_to_na`; on 4 of the 47 committed runs it was not, and there the `1` is real, so read the warning before confirming). The harness also nulls every score on a rubric dimension a test names in `na_dimensions` (`coerced_review_dimension_to_na`, `unit-test-spec.md` §5.14): that null is deliberate, a tag-gated validator on the test grades what the dimension held, and it should be confirmed as N/A, not corrected to a 1. So when the judge emits a score, **`null` never means the skill produced nothing** — that is a 1 — but a coerced `null` means the harness left the field blank, and correcting it back to 1 is how a skill doing its own task inline gets caught. A rubric null on a positive test is the **top-priority** signal for the review sample's targeted slot, because `_compute_outcome` gates on 1 and 2 and null is neither — so a null standing in for a 1 would record the run as a pass. One such test is prioritised per run, not all of them.

**Base dimensions (always graded):** Correctness, Completeness, Tool Arguments. Base dimensions don't consume the 3–5 rubric budget.

The run-log-level `outcome` (`pass | partial | fail | aborted`) is per-test, not per-dimension — aggregated across runs for dashboard reporting. The `expected_outcome: xfail` marker is retired (lead, 2026-10-06: "We no longer allow xfail. If you add a test you must make sure it passes"). Add no new marker; the ones still committed are removed by the next PR that touches their skill (rule 10), which makes the test pass. If its fix belongs to another open issue, delete the test file instead (keep its scenario and MCP fixtures) and add "restore `<test id>` from git (deleted in PR #N) and make it pass 3 of 3" to that issue's done-when, naming any validator the deletion leaves with no test (lead, 2026-10-06). The runner still reads a marked failure as suppressed; `check_runlogs.py` does not.

**Reading an `aborted` row.** `aborted` is not a failed test — it produced no gradeable result, so nothing about it says anything about the skill. **Always read its reason before treating it as a signal**, and the harness now prints one everywhere: inline on the live progress line (`✗ [3/20] ut_x (citation) — aborted [sdk_stream_silence]`), in the `REASON` column of the end-of-suite table, and grouped in the `Outcomes:` line beneath it. The reason decides who owns it, and the split is the same one the exit code makes: `not_runnable` and `unmatched_tool_call` are **test-corpus** problems (exit 2) and belong to whoever wrote the test; everything else — `error`, `sdk_stream_silence`, the caps — is an **execution** problem (exit 3) and is usually the environment, not the corpus. **One case is not an abort even though it hit a cap:** a run that *failed a deterministic validator* and then hit `max_wall_clock_seconds`, `max_turns` or `max_tool_calls` is recorded `fail`, not `aborted` (issue #1866 V7) — the validator caught a real defect, and demoting the outcome keeps it from hiding behind a timeout. Its `aborted_reason` is still populated and the harness still prints it: the end-of-suite table shows the cap in the `REASON` column of the `fail` row, and the live line reads `— fail [hit max_turns]` (an abort reads `— aborted [max_turns]`). So the cap reason on a `fail` row is that case, not a contradiction — and it does not vanish from the operator's view. A suite where nearly every test aborted with the same reason is an environment failure, not twenty skill regressions; re-run it before reading anything into the results. The harness now enforces this: a suite-level breaker stops submitting new tests when transient aborts (`error`, `sdk_stream_silence`) reach the threshold, and writes a scratch log instead of a releasable candidate.

**`quota_exhausted` is the one execution abort that is not transient.** The seat's subscription limit is deterministic until its window resets, so retrying burns attempts in seconds against something that clears in hours — and every test still to run would abort the same way. It is excluded from the breaker's transient set and from the orchestrator's retry set, and **one** is decisive rather than needing the breaker's 4-abort/20% ratio: the suite stops submitting, promotes what finished to a `scratch_` log, and exits 3 without minting a releasable `v{N}`. Read `runs[].error` for the evidence — it carries the SDK's error string plus whichever rate-limit signals fired. That field is why this is now legible at all: a quota once shipped inside a committed run log, retried three times, with the PR body describing it as "an SDK/execution error" while the quota line sat unread in `output.text_response` (#2192).

**Read every outcome off the end-of-suite table, never the live progress lines.** The progress stream is long and gets truncated in captured output, so a test you did not see is a test you did not read — not a pass. Inferring "it passed" from absence in a `tail` is how a `fail` gets reported as a `pass`.

**Before calling a red test a regression, get its non-pass rate across the committed run logs: its `runs[0]` outcome in each `v*.json` in the skill's run-log dir.** `make eval-health SKILL=<skill>` lists only the tests already below the bar whose newest first run is also non-pass. One run is not a measurement. `record-extraction`'s four committed logs span **17, 19, 24 and 24 passes (of 27–28 tests) with no code change between them**, and per-test rates inside that spread run as high as 3-of-4 non-pass (`ut_record_extraction_009`, `_021`). A red run inside a test's normal rate says nothing about the change under review. It costs **no API spend**, so do it *before* diagnosing, not after. Committed logs read optimistic: rule 6 keeps out every log in which a test failed its retries. Worked instance and the per-test table: issue #1443.

**Clearing a card that names specific tests: `--runs-per-test 3`, then one committed run.** A card clears when each test it names comes back `flaky: false` and non-failing on `run_tests.py --test <ut_id> --runs-per-test 3` — a scratch run; paste its `per_run_outcomes` into the PR body — followed by one normal committed `make eval-skill SKILL=<skill>`. This is the same API spend as three suite runs but one annotation pass instead of three, no snapshot clock to reset, and it names *which* test is inconsistent. It replaces the retired "three consecutive all-green suite runs" bar, which graded the whole suite: one unrelated flapper blocked a card that had fixed every red it named (across the baseline-reds suites, runs with zero fail/abort were 8 of 54, so three-in-a-row was ~2%). A *committed* ×3 log was rejected for the same reason — Rule 6 grades every test in a log, so a ×3 suite log would let one unrelated flapper red the card at ~3× the spend — which is why the ×3 run is a scratch run and Rule 6 is unchanged.

It matters because **rule 2 makes "the baseline" whatever ran last.** It gates on the run log the PR adds (else the newest full-skill log) being active, so every behavioural change commits a fresh run, and anyone comparing a new run against the previous one inherits wherever in that spread the previous run landed: when the previous run sat at the top of the range, an ordinary next run reads as a multi-test regression. Two limits on the remedy — **`tests[].flaky` carries only part of this signal**, since `runlog.py` computes it *within* one test entry across its `runs[]`. In a committed log it fires only on a test that failed and was fail-retried; a test that happened to pass its one run reads `false` whatever its real rate (before fail-retries it was false on all 1,893 test entries across 122 committed logs, measured 2026-08-24, and `rubric-critic` consumes it as an input). The cross-log rate is what `make eval-health` reads — and retention keeps only the newest 5 run logs per skill, so a suite's window holds those 5.

## Snapshot model

Every run log embeds a `snapshot: {repo-relative-path: sha256-of-normalized-content}` block covering every file the run depended on:

- `packages/engine/plugin/skills/<skill>/**`, or `eval/skills/<skill>/**` for a test-only skill
- `eval/tests/unit/<skill>/**` (rubric + test JSONs)
- referenced `eval/fixtures/scenarios/<name>/**`
- referenced `eval/fixtures/mcp/<name>.json`
- a plugin hook file in `snapshot.TAG_INPUTS`, in a suite whose tests carry its tag
  (a key ending in `:` matches by prefix): `no_project_route.py` for
  `names-collections-only-from-search`, `agent_relay_note.py` for `relays-each:<agent>`
- plugin agents, in one of two forms (`agent_embed_forms` in `snapshot.py`): the
  suite's own agent and every agent a test names in `execution.run_agents` as the
  full file; in a **routing suite** (one with a unit-test dir whose SKILL.md names
  an `@plugin:` agent — today only `research`) every other staged agent as
  `packages/engine/plugin/agents/<name>.md#frontmatter`, a digest of its `name`,
  `description`, `tools` and `disallowedTools` only. Every other agent spawn is
  denied in a unit run, so its body cannot change the result; its frontmatter is
  what the router reads when it picks a hand-off. A body-only edit to an agent no
  test runs therefore leaves `research`'s log active. Adding a new agent stales
  nothing until the suite's next run — an accepted gap

By design this is conservative on the **skill side**: editing **any** file under the skill dir — including a `references/` doc or even a comment — flips prior run logs inactive and forces a re-run. That is intentional: a reference-doc change can change behavior, and a cheap re-run is the price of a trustworthy active-state check; docs and comments are **not** excluded from the snapshot.

MCP tool source (`packages/engine/mcp-server/src/**`) is deliberately **not** in the snapshot (changed 2026-06). The harness serves every tool call from a mock fixture (`mock_mcp.py`); the only real-code path is `LIVE_TOOLS`, which runs the **compiled** `build/**` output, not `src/`. So MCP source is not a dependency of a run — tracking it (the original conservative design) flipped *every* skill's run log inactive on any `src/` edit while the run never executed that code, which under active development was pure churn with no eval signal. Tool-code correctness is Vitest's job (`packages/engine/mcp-server/tests/`), not the runlog snapshot's. Legacy run logs that embedded the whole `src/**` tree stay active: `diff_snapshot_vs_disk` (Python) and `diffSnapshotVsDisk` (TS) both skip keys under that prefix, so no re-run is needed to clear them. What a run *is* affected by on the tool side is tracked separately, in the envelope's `instrument` field (rule 2c), and every part of it only **warns**: the advertised `description`/`inputSchema` of each tool a suite's fixtures serve, read from the compiled `build/tool-schemas.js` (it blocked from 2026-10-06 until the lead made it warn on 2026-10-29), the LIVE_TOOLS schemas advertised to every suite, and the compiled entry module of each live tool a run called. Of the instrument, only the suite's own validator file blocks.

`eval/harness/judge/prompt.md` is **not** in the snapshot — it's project-global and gets a separate `judge_prompt_hash` field. This keeps "activate this run log" a per-skill operation; activating skill A's v1 doesn't clobber skill B's judge calibration.

Normalization rules (shared with `eval/app/lib/snapshot.ts`):
- JSON files: parse + re-emit with sorted keys, indent=2, trailing newline. Test JSONs (`eval/tests/unit/*/*.json`) also strip `test.{name,description}` cosmetic fields. `tags` is **not** cosmetic — it selects validators and changes outcome computation (issue #2694).
- Text files (`.md`, `.txt`, `.yaml`, `.yml`, …): CRLF → LF, ensure trailing newline.

## Releasable invocations

| Invocation | Releasable? | Filename |
|---|---|---|
| `run_tests.py --skill <name>` (no `--tag`) | yes | `v{N}_<ts>.json` |
| `run_tests.py --skill <name> --tag <t>` | no | `scratch_<ts>.json` |
| `run_tests.py --test ut_xxx` | no | `scratch_<ts>.json` |
| `run_tests.py --tag <t>` (no `--skill`) | no | `scratch_<ts>.json` per skill |
| `run_tests.py ... --store pg` (U15) | no | `scratch_<ts>.json` under `eval/runlogs/unit-pg/<skill>/` — committed, judged by `make unit-pg-parity` |

Scratch runs are gitignored via `.gitignore` patterns on `eval/runlogs/unit/*/scratch_*.json` and the matching `.ann.json`. They never enter version control, and never participate in active-state or comparison.

## GitHub Action rules

`.github/workflows/check-runlogs.yml` runs on every PR and invokes `eval/harness/scripts/check_runlogs.py` when the PR touches `eval/runlogs/unit/**`, `eval/tests/unit/**`, `eval/skills/**`, `packages/engine/plugin/skills/**`, `packages/engine/plugin/agents/**`, `eval/fixtures/**`, `eval/harness/**`, `packages/engine/plugin/hooks/**` (a `snapshot.TAG_INPUTS` hook is in the snapshot of the suites carrying its tag), `packages/engine/plugin/main-thread.json`, `docs/**`, the root `CLAUDE.md`, `DEVELOPMENT.md` or `README.md`, or the workflow file itself (its `scope` step's `PATTERNS`). `packages/engine/mcp-server/src/**` and the engine's `package.json`, `package-lock.json` and `tsconfig.json` trigger it too, for rule 2c: MCP source is not in the snapshot, but a tool description edit moves the `instrument` fingerprint. Thirteen blocking rules (2b and 2c block on part of their scope and warn on the rest) + two warn-only checks:

| Rule | Severity | What |
|---|---|---|
| 2 | block | The run log **this PR adds** for each touched skill is **active** — its snapshot matches the current PR-branch state. That is the newest `v{N}_<ts>.json` it adds by `(version, timestamp)`. It outranks any log the PR did not add: a run `main` gained after the PR's run would otherwise be graded in its place and the PR's own run checked by nothing (#3272). A PR that adds no run log (SKILL.md-only, annotation-only, cosmetic-skip) falls back to the full-skill run log that landed on `main` last (`latest_full_skill_runlog` in `harness/versioning.py` with `BASE_SHA`: ordered by the first-parent commit that added each log, so a suite re-run on a long-lived branch is not shadowed by an older-instrument run another PR merged first; logs that landed together are ordered by when they ran, from the filename's timestamp). That fallback log blocks only on a snapshot file this PR changed: a file `main` had already left stale — a change waived with a cosmetic-skip label on the PR that made it — warns, so no later PR re-applies the waiver. Rules 2b, 2c and 2f, `make judge-regrade` (ordering by `origin/main`) and rule 11's merge-base read resolve "the latest run log" the same way. The message says which log was graded and why. **Cosmetic-skip, per skill:** a senior can apply `eval-cosmetic-skip:<skill>` (the run-log directory name) for a skill whose change is behavior-neutral; the workflow passes the PR's label names as `COSMETIC_SKIP_LABELS` and this rule downgrades to a warning for that skill only (no re-run). Every other touched skill keeps the block, and the bare `eval-cosmetic-skip` label waives nothing. |
| 2b | block | **Prompt half:** on a PR that touches `eval/harness/judge/prompt.md`, every suite's latest run log must carry the current `judge_prompt_hash`; satisfy with `make judge-regrade`. **Render half:** on a PR that touches the code that *renders* the judge's input (`judge.py`, `orchestrator.py`, `scenario_brief.py`, `rubric.py`, `skill_runner.py`, `judge_render.py`), every suite's latest log must carry the current `judge_render_hash` — but the rule **recomputes** the hash rather than blocking on "file touched", so an edit to one of those files outside the render graph passes. Same satisfaction path. Both halves warn instead on a log rule 2 already reports skill-side stale, and the render half warns (never blocks) on a log written before the field, which has no hash to compare. On a log the PR did not add, the render half also warns rather than blocks when the PR does not **move** the hash — the hash computed from a checkout of `BASE_SHA` the workflow makes (`BASE_TREE`, via `base_judge_render_hash`) equals the current one. That mismatch is debt owed on whichever PR moved the render code, and without this every later PR that merely touches a trigger file inherits it, exactly as the 2c row below describes for a suite validator. With no base to read it blocks as before, and a log the PR adds gets no such downgrade. |
| 2c | block | The graded run log's `instrument` fingerprint (`eval/harness/harness/instrument.py`) matches the current one. **Blocks** on `validators.suite` (`eval/harness/validators/test_<skill>.py`, as a normalised AST: comments, docstrings, messages and local names drop out); clear it with one `make eval-skill SKILL=<skill>`. **Warns** on `tools.fixture` (the description/inputSchema of every tool this suite's fixtures serve; lead, 2026-10-29, so a tool description edit never owes a re-run of the suites that serve it), on the main thread's model (a log whose envelope `model` is not the one `packages/engine/plugin/main-thread.json` names; a change to that file opens every suite), and on the corpus-wide halves — `validators.shared` (`test_universal.py`, `validators_lib.py`, and every harness module a validator file imports, transitively — `harness/dates.py`, `harness/mock_mcp.py`, `provenance_report.py` and the rest, derived by an AST walk), `tools.live` (the LIVE_TOOLS schemas every suite advertises) and `live_modules` (each called live tool's compiled entry module) — because blocking there would owe a paid re-run of every suite (decided 2026-10-14 on issue #2479). A log with no `instrument` warns and passes; it arms on the suite's next run. Downgrades a block to a warning on a log rule 2 itself blocked in the same run, and on a skill whose `eval-cosmetic-skip:<skill>` label is set (as rule 2 does). On a log the PR did not add, also warns rather than blocks on a suite validator `main` already has at its current value: that change was waived or owed on the PR that made it, and without this every later PR that reopens the suite inherits it. `main`'s value comes from a checkout of `BASE_SHA` the workflow makes (`BASE_TREE`); with none to read, it blocks as before. A log the PR adds is its own evidence and must match the tree it merges into, so it gets no such downgrade. Fires on the PR's touched suites plus every suite whose fingerprint the PR's paths could move (validators, `instrument.py`, `mock_mcp.py`, any module in the validators' import closure, a deleted harness module, a suite validator whose harness imports changed since the merge base, engine `src/` and build inputs). The workflow builds the engine so the gate can read `build/tool-schemas.js`. |
| 3 | block | The same run log's `.ann.json` has a correction entry for every dimension of each test named in its `review_sample` (3 rotation + 1 targeted + 1 random, plus every test that failed, scored a 1 or 2 on any dimension, or carries a `coerced_routing_negative_to_na` warning, so the count varies by run), plus a written comment on each that is not a confirmed pass. A test whose run failed a validator counts: its rows are in `outcome_summary.review_dimensions`, not the empty aggregate. A run log with no `review_sample` — every one written before sampling shipped — still owes every dimension of every test. (A cosmetic-skip PR re-runs nothing, so it adds no run log and the target is the *prior* one, the fallback in rule 2: its already-complete `.ann.json` satisfies this with no re-grade — and because rule 3 still runs, an unannotated baseline can't be waved through.) |
| 4 | block | No two files under `eval/tests/unit/**` share a `test.id`. Runs only when the PR touches a test file, and then scans the whole corpus (a duplicate's other half can sit in an untouched skill). Duplicates corrupt grading silently: the harness collects every file, so one run log carries two `tests[]` entries under one `test_id`, and annotations key on `(test_id, dimension_source, dimension_name)` — one test's corrections become the other's, and rule 3 still passes because the lookup finds *a* correction for every dimension. |
| 5 | block | Every committed unit `.ann.json` parses as JSON. Corpus-wide, not per-skill — an unparseable annotation used to kill the whole check with a raw traceback, leaving every later skill unchecked. |
| 6 | block | No test in a run log **this PR adds** resolves to `fail` or `aborted`. **Zero reds, not zero new reds** (lead ruling 2026-09-22) — there is no carry list and no exemption, because "it was already red before my change" is the excuse the rule exists to remove: a suite carrying reds cannot answer "did my refactor break something". `partial` never blocks. An `expected_outcome: xfail` marker suppresses nothing: a marked test that fails is red (lead, 2026-10-06). A fail-retried test resolves through the same aggregate: `[fail, pass, pass, pass]` is a pass, `[fail, pass, fail]` a red. Grades **every** log the PR adds, where rules 2, 2b and 3 grade the one that decides the PR (its newest run log), so a red in an earlier added run log still blocks. **Regrade arm:** a run log the PR *modifies* is also graded, but only on the outcome MOVING — a test that goes to `fail`/`aborted` from anything else blocks, while one already red at the merge base does not, because the PR did not author that run. The predicate is the move, not the file change, so a `prune_runlogs.py` rehash or prune still marks nothing touched. Added because `make judge-regrade` rewrites grades in place and a re-sampled verdict can go red: two tests moved to `fail` across 28 regraded suites while this rule reported "graded 0 added run log(s)" and passed. |
| 7 | block | A deleted run log / annotation is a legitimate **keep-newest-K prune**, not a hand-deletion beyond the prune rule that silently destroys committed genealogist grading (#2737, the #2579/B9 incident: a `.json`+`.ann.json` pair holding 36 corrections dropped with only 4 run logs on disk where the rule keeps 5). No frozen baseline: the keep set is recomputed from filenames via `prunable_candidates(head_candidates ∪ deleted_candidates, keep=DEFAULT_KEEP_CANDIDATES)`, keyed on the constant so a deeper prune changes it in the same PR. Head run logs are read from the PR's **own** head tree (`HEAD_SHA`) when it is available, not from the working tree: CI checks out the MERGE commit, whose tree also holds run logs only `main` wrote, and those pad the prunable set enough to accept a within-keep hand-deletion. Flags two shapes: an annotation deleted while its run log survives at head; a run log the recomputed prunable set would have kept. Exempts a wholly-deleted skill. Reads the deleted set via `--no-renames` — without it git pairs a prune's delete+add as a rename and `--diff-filter=D` hides the deletion. |
| 8 | block | Every `LLM: <a> → Junior: <b>` header inside a unit `.ann.json` comment carries at most one header, and no header whose `<b>` disagrees with the entry's own `corrected_score`. Corpus-wide over `runlogs/unit/`. The header is what `buildPrComment` (page.tsx) generates; a stale paste-back is the only known producer of incoherence (#2487). |
| 9 | block | Every committed run log's aggregate `tests[].outcome` is in the schema enum (pass/partial/fail/aborted). Corpus-wide, because the straggler class arrives by **merge**, not as a PR-added file: rule 6 grades only PR-added logs and reads the per-run `runs[].outcome`, so a retired `xfail`/`xpass` aggregate landed on main concurrently with the enum narrowing was checked by nothing (#2842). Flags a *present* value outside the enum; a missing/absent field is a `required`-schema violation the harness write path already rejects. |
| 10 | block | A skill this PR touches carries no `expected_outcome: xfail` marker in `eval/tests/unit/<skill>/`. This is how the committed markers retire: whoever next edits the skill removes them and makes the tests pass, in the run the edit already owes under rule 2 (lead, 2026-10-06), or deletes a test whose fix belongs to another open issue and adds its restore to that issue's done-when. It also blocks adding a marker. Warn-only under that skill's `eval-cosmetic-skip:<skill>` label, which says the edit needs no re-run. |
| 11 | block | In the run log this PR adds for a touched skill, no `negative.grade_on_invariant` test skips, on every run, a validator that is gated on a tag the test carried at the merge base and that passed on it in the merge base's newest full-skill log. Catches a swapped or renamed gate tag, which the runnability gate cannot see: it only asks that some tag reach some gate. Exempt when that validator no longer exists, or when the PR edits the test's `negative.explanation` (a deliberate retarget). Only tag-gated validators are compared, so an ungated one that skips on activation does not block. When the PR edits a file under `eval/harness/validators/`, every suite whose added log this rule did not grade is compared on the gate maps instead: a validator gated at the merge base on one of a `grade_on_invariant` test's tags, still gated at head but on none of them, blocks (same explanation exemption). Otherwise a PR that adds no log is not graded, and the base is read from git, so a local run without `BASE_SHA`/`HEAD_SHA` warns that it did not run. |
| 12 | block | Every committed run log entry's `outcome_summary` agrees with what its own `runs[]` produce: `outcome`, `flaky`, `per_run_outcomes`, and the `aggregated_dimensions` and `review_dimensions` **scores** (the latter only where the key exists; 199 entries predate it), matched by `(source, name)` so a row reorder alone passes. Corpus-wide, like rule 9. Compares `harness.outcomes.consequential` before and after `refresh_test_entry_outcome`, the same definition `judge_regrade --reaggregate` writes by. Scores, not rationale: an older log keeps its stale representative prose by ruling, and its `runs[]` are authoritative (#3936). Fix a hit by rebuilding the entry from its runs and adding any test that makes mandatory to `review_sample` (`--reaggregate` does both on a suite's latest log), never by hand. |

**Which changes mark a skill "touched"** (rules 2, 3, 10 and 11) differs by path class. A **modification** to a skill body, a unit test, or a referenced plugin agent gates that skill — the snapshot is invalidated whether the file was added or edited. A plugin agent's edit follows the key the suite's graded run log holds for it: a full-body key gates on any edit; a `#frontmatter` key gates only when the frontmatter changed between the merge-base and HEAD (fail closed when git cannot answer); no key, no gate. A run log is different: it is not an input to its own snapshot, so only an **added** (or renamed-into-place) run log gates its skill. Modifying or deleting committed run logs — what `scripts/prune_runlogs.py` does when it rehashes or prunes — marks nothing touched.

**Fixture arm of rule 2 (warn-only).** A run log's snapshot embeds the
`eval/fixtures/scenarios/<name>/**` and `eval/fixtures/mcp/<name>.json` files
its tests referenced, so editing a shared fixture invalidates the snapshot of
every skill whose tests reference it — yet a fixture edit does not touch those
skills' dirs, so rules 2/3 never fired and the stale run log passed green
(#987/#1094). `check_runlogs.py` now maps a changed fixture to its referencing
skills — `skills_referencing_fixtures`, resolving a scenario by **directory
name** (a test's `input.scenario`) and an mcp fixture by **bare name**, i.e.
`.json` stripped (a bare entry in a test's `mcp_fixtures[]`) — and emits a
`::warning::` for each whose latest run log is now stale. This arm is
**warn-only: it never blocks** (`rule2_fixture_touched`). Blocking was
rejected: ~20 of ~25 skills' latest run logs are already stale on `main` from
prior fixture drift, and `mid-research-flynn` alone is referenced by 20 skills,
so the first fixture-only PR under a blocking gate would fire a ~$160–240 /
20-annotation re-run wave — and the cheapest way out would be
an `eval-cosmetic-skip:<skill>` label, which is documented for behavior-neutral edits only. A
gate too expensive to satisfy trains people to bypass it on exactly the edits
that are *not* neutral, which is worse than no gate. Blocking only on *new*
staleness (warning the pre-existing baseline, blocking a fixture edit that
newly breaks a previously-active skill) is the named target end-state; it needs
a frozen-baseline anchor not yet designed, tracked as #1242.

The `eval-cosmetic-skip:<skill>` labels are for genuinely behavior-neutral edits only (rewording, typos, comments, formatting), one label per skill so a neutral edit to one skill cannot carry a behavioral edit to another. A touched plugin agent gates the skills whose snapshots embed it (for a `#frontmatter` key, only on a frontmatter change), so the waiver names each gated **skill**, not the agent. **The bypass expires on every new push**, so it can't outlive the commit it was approved for — a later substantive push re-reds the check until the senior re-applies. Only rule 2 is relaxed.

That expiry is decided **from the event, not from the label**: on a `synchronize` the workflow passes no labels (`COSMETIC_SKIP_LABELS` empty) without reading the labels API at all. Deciding it this way needs no write token, which is what makes it hold on a PR from a fork. The labels *are* still removed on a push — by `.github/workflows/cosmetic-skip-strip.yml`, a separate `pull_request_target` workflow — but only so the PR's UI matches; nothing enforcing rule 2 depends on it. Until 2026-07-31 the removal was the enforcement, done inside `check-runlogs.yml` and then re-read; on a fork PR that job holds a read-only token, so the removal 403'd, `|| true` swallowed it, and the bypass silently survived every later push. Don't reintroduce a label read on the `synchronize` path. Full workflow + the one-time `gh label create` loop: `eval/README.md` "Cosmetic-change exemption". Each label must exist in the repo (a new skill needs its own), and seniors need Triage/Write to apply them.

**Suiteless-skill exemption.** Skills listed in `RUNLOG_GATE_EXEMPT_SKILLS` in `check_runlogs.py` are dropped from the per-skill rules (2 + 3). Currently only `forget-and-rederive` is exempt (issue #1152 owns that one). `research` was formerly exempt but gained a trigger corpus and is now gated. The exemption is keyed on directory existence, not name (the `exempt_suiteless` filter in `main`): a skill in the set that later gains an `eval/tests/unit/<skill>/` dir stops being exempt automatically, so adding a unit suite arms the gate with no second edit to the set — pruning the now-suited entry is optional tidiness.

**Running the gate locally: merge `main` first, or it answers for the wrong run log.** A PR that adds a run log is graded on that one. When it adds none (a SKILL.md-only, annotation-only or cosmetic-skip PR), `check_runlogs.py` falls back to "the latest full-skill run log", which it resolves by globbing the **working tree** it runs in, not `main`. That fallback is the case below. On a branch whose base is behind, a run log that `main` has already superseded is still the newest file on disk, so the script reports *its* staleness as if it were current — silently, with no signal that a newer one exists. The failure is not a false green: it is a true statement about a superseded artifact, which reads as a conclusion about the live one. To settle whether a run log is stale on `main` independently of your branch, check it out in a throwaway worktree and call the harness's own comparator rather than rehashing by hand: `git worktree add --detach <tmp> origin/main`, then `diff_snapshot_vs_disk(snapshot, <tmp>)` from `harness/snapshot.py`. Zero diffs there means the run log is active on `main` and **your branch's edit is what stales it**; a non-empty diff means the debt predates you. That distinction decides who owes the re-run, which is why it is worth the worktree. Do not hand-roll the normalisation to shortcut this — text files are CRLF-to-LF plus a trailing newline, but JSON is parsed and re-emitted with `test.{name,description}` stripped on test JSONs, and a hand-written hash will disagree with the snapshot for reasons that look like drift. Worked case (PR #2651, 2026-09-21): a local run on an unmerged base reported `hypothesis-tracking`'s `v1_2026-09-01_13-17-15.json` as stale from an earlier PR, and the argument "this warning is not ours" was published on that basis. `v1_2026-09-18_15-42-44.json` had landed on `main` five hours earlier in #2662, was active there with zero diffs, and the branch's one-word scenario-README edit was exactly what took it out of active. A senior had already conceded to the wrong correction before the newer run log was noticed.

The same workflow also runs `eval/harness/scripts/check_tool_coverage.py` (warn-only): it flags any skill whose `allowed-tools` declares a tool with no fixture in its test corpus. `image_read` is exempt — the mock cannot emit image content blocks; see `docs/specs/unit-test-spec.md` §15 "Uncovered tool calls".

The inverse direction also runs: `eval/harness/scripts/check_rubric_tool_drift.py` (warn-only) flags a tool name in a skill's `rubric.md` or a test's `judge_context`, or in an agent's body, that is absent from that skill's/agent's declared tools — grading prose talking about a call the architecture no longer lets the skill make. This is what would have caught `search-records`' rubric still failing runs for `same_person`/`source_attachments` two contracts after they were folded into `record_search`. Two mechanical false-positive sources are filtered before scanning: a skill that delegates to a plugin agent via `@plugin:<name>` (e.g. `record-extraction` -> `record-extractor`) has that agent's own `tools:` frontmatter unioned into its declared set, since prose describing a delegated call (`extraction_append`, `record_person_matches`, …) isn't drift; and `login`/`logout` are excluded from the scanned vocabulary entirely (`COMMON_WORD_EXEMPTIONS`) since they double as ordinary English words no skill ever calls itself. What's left has a real, not-mechanically-filterable false-positive rate: a rubric/judge_context legitimately naming a tool that belongs to a *different* skill (e.g. a routing test's `judge_context` naming `validate_research_schema`, which belongs to `validate-schema`) isn't drift either. These are handled by the centralized `SUPPRESSIONS` list in `check_rubric_tool_drift.py` (issue #1522; inline comments were rejected — `judge_context` strings are verbatim judge input and agent bodies forbid comments). Run `python eval/harness/scripts/check_rubric_tool_drift.py` to see the current unsuppressed count. **The corpus was triaged site-by-site on 2026-09-24 (issue #2745): of 92 hits, 78 are false positives now carried as `SUPPRESSIONS` entries — each quoting the phrase that makes it one — and 14 are genuine drift, left unsuppressed on purpose.** That is the first measurement of the split; the "about 20% genuine" share the script's 2026-07-30 docstring asserted, and which `docs/lead-themes-2026-09-05.md` records as never re-measured, was close — 15% (14 of 92). The three suppressed shapes are a negative mention (prose naming a tool to forbid it), a not-needed mention ("do not penalize", "not expected to call"), and a cross-owner mention (another skill's or agent's tool, or a stub/live callee's). The 14 genuine hits are one shape: grading prose asserting a call is **expected** that the skill cannot make — 11 `search-records` and 2 `proof-conclusion` `judge_context` notes reading "a `validate_research_schema` call … is acceptable **and expected**", plus the `person-evidence` agent body's "use `place_distance` when coordinates are available", a tool it does not hold. `tree-edit`, `research-exhaustiveness` and `init-project` are **not** drift, though an earlier version of this paragraph named them as the clearest cases: every one of their `validate_research_schema` mentions already said the call was not needed, and all are suppressed. **A warning that survives suppression is a real finding; read it, and route it to the skill's eval-slot card rather than suppressing it.**

A third warn-only lint runs alongside them: `eval/harness/scripts/check_negative_reciprocity.py` builds the directed skill-routing graph from every negative test (`test.skill` → each entry of `negative.correct_skill`) and diffs it against its own transpose, warning once per edge that is pinned from one side only. `correct_skill: ["x","y"]` is two edges; `correct_skill: []` is zero; a skill naming *itself* is zero, since `A → A` has no reciprocal to write (four tests do this deliberately, to say the skill under test handling the request is also acceptable); and an edge whose target has no `eval/tests/unit/<target>/` directory is skipped, since a reciprocal has nowhere to live (`forget-and-rederive` is the only such skill today; `research` now has a suite). It enforces a rule that already exists — `docs/specs/unit-test-spec.md` § 6 "Boundary testing pattern" — rather than adding doctrine, and it exists because the one-directional case is a real regression: after DO-NOT clauses separated `search-familysearch-wiki` from `locality-guide`, Pennsylvania Quaker questions started routing to the wrong skill and it was caught by hand, not by the suite (issue #822; the fix, `ut_locality_guide_025`, is the reciprocal that now pins that pair from both sides).

**There is deliberately no baseline file and no count threshold — 49 of the corpus's 89 routing edges are one-directional today and the check still exits 0.** Both mechanisms were considered and rejected when it shipped (issue #945). An allowlist would tax exactly the behaviour we want: every future description-widening PR that adds one negative test would owe the reciprocal in the *other* skill's directory, which touches a second skill and so buys a second `make eval-skill` run plus a genealogist annotation, indefinitely. A count threshold is silently wrong — remove one edge, add another, the count is unchanged and CI stays green. If this is ever promoted to blocking it must compare the edge **set**, and that promotion should wait until someone has triaged which unbacked edges are deliberate one-directional near-misses, exactly as the sibling lint's unsuppressed hits are being triaged (issue #1522). Unlike its siblings the warnings carry no `file=` annotation: the offence is the *absence* of a file in the target skill's directory, so there is nothing to point at and annotating the source-side test would mark a file that is correct. The declaring test ids are named in the message text instead.

### E2E checks (`check-e2e-fixtures.yml`)

A **separate** workflow, triggered on `eval/tests/e2e/**`, `eval/runlogs/e2e/**`, and its own script, runs `check_e2e_fixtures.py` — five blocking checks plus three warns:

| Check | Severity | What |
|---|---|---|
| Grading gate | **block** | Every `run-<ts>.json` **added in the PR, or renamed into it,** that produced a final tree (`run-<ts>.final-tree.gedcomx.json` present) must ship its `run-<ts>.ann.json` sibling in the same PR. Grading is same-PR. Treeless runs (crash/skip before a tree) are exempt, and so are `host_slept` runs, whose judge was skipped on purpose. Scoped via `git diff --diff-filter=AR` (`BASE_SHA`/`HEAD_SHA`) — **AR, not A**, so promoting a run out of quarantine, which arrives as a rename, is caught: every quarantined run has a final tree and no annotation, so that is exactly the population this gate rejects. Both siblings must be **committed at `HEAD_SHA`**, not merely present on disk, so a local run and CI agree. Blocks a second way: if the `BASE_SHA`..`HEAD_SHA` diff cannot be taken (unfetched commit, not a repo) it refuses rather than reporting zero added logs. |
| Annotation validation | **block** | Every `.ann.json` in the e2e corpus is run through structural rungs (parse, known keys, per_finding present, blind_bundle_digest, fixture readable, final tree/research readable, id/key drift, findings_hash, enum validation). PR-touched annotations (A/R/M in the diff, siblings of A/R run logs, or every annotation under a fixture whose `expected-findings.json` the PR changed, or whose `fixture.json` it changed outside the top-level `hint` the bundle digest ignores) block on violations; a blind_bundle_digest mismatch blocks wherever it is, since it means the PR edited a graded file; other pre-existing corpus violations only warn. Reads the checkout, not `HEAD_SHA`. |
| 1M-window gate | **block** | A run log **added or renamed into** `eval/runlogs/e2e/` whose `usage.betas` is non-empty — i.e. made with `--context-1m`. A 1M window changes the compaction count and the cache-gap structure, which is what `e2e-compaction` and `e2e-cache-window` measure, and `all_result_jsons` scans the corpus with no exclusion, so such a run lands at maximum weight. Selected with `--diff-filter=AR`, not `A`: promoting a run out of quarantine is a **rename**, which `A` does not report. Read from the `HEAD_SHA` tree. Keep the run in a sibling directory outside `eval/runlogs/e2e/`. |
| Tool-search-off gate | **block** | A run log **added or renamed into** `eval/runlogs/e2e/` whose flat `usage.tool_search` or `usage.tool_search_offered` is `false` — made with `--no-tool-search`, or turned off underneath an "on" run by an inherited `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`. With every tool schema loaded up front its context size, cache figures and ToolSearch count are not the corpus's. Strict `is False`: absent (every run before the fields) and `null` pass. Cannot see a run the CLI's per-model gate turned off — its init list still offers ToolSearch. Same AR selection and `HEAD_SHA` read as the 1M gate; `run_e2e.py` already refuses `--no-tool-search` under the default root. |
| Credential gate | **block** | A run log **added, renamed or modified** in the PR whose committed text carries a live FamilySearch, OpenRouter or Anthropic credential (patterns duplicated from `harness/redact.py`, byte-identity asserted by the test). Redact to a `[REDACTED-...]` placeholder and rotate the credential. |
| Unresolved draft | warn | A PR-added run log whose fixture README still carries `DRAFT PENDING ADJUDICATION` — the run scored an unverified record hint rather than a genealogist-resolved answer, so its verdict and grade mean less than they appear to. One warning per fixture. Cleared by `/resolve-record-hint` (e2e-testing-guide.md Step 1a) removing the marker. |
| Component-derivation drift | warn | A PR-added run log whose finding has a stored `matched` disagreeing with `derive_matched` of its own `link` components. `apply_component_derivation` reconciles this for `relationship` findings only, so a `source`, `fact` or `person` finding keeps whatever label the judge wrote (`e2e-test-spec.md` §3.4.2). Reports the disagreement; does **not** widen the derivation — `fact` is excluded from the derivation but deliberately *not* from this report. Skipped only for findings already derived (`matched_model` present), `avoid` findings, and findings carrying no `link` component to derive from. **Mostly forward-looking:** of 448 findings across the 155 committed run logs, 433 predate `components` entirely and 8 are evaluated, so a clean run is thin evidence rather than calibration. |
| Re-grade drift | warn | A `.ann.json` **modified** in the PR whose `per_finding` label moved on a finding that is identical in `expected-findings.json` at the merge-base of `BASE_SHA` and `HEAD_SHA` and at `HEAD_SHA`, compared per finding id (merge-base, because CI's `BASE_SHA` is main's tip and a re-grade main gained after the branch point would otherwise show, reversed). `findings_hash` is whole-file, so rewording one finding forces a re-grade of every label, and the untouched ones can drift (issue #3614: PR #3605 moved catharina-gosner-daughter f2 that way). Names the annotation, finding id and old → new. Warn, not block: a deliberate re-grade is legitimate (PR #1691's jens-nielsen f1 was one). Silent on added or renamed annotations and on a finding id absent on either side. Runs before the blocking gates, so a re-grade PR that also trips one still shows it. |

**Fixture validity is not CI-gated.** Whether a fixture has a committed *passing* run log (proof it is solvable from live FamilySearch — spec §14) is a recommended authoring practice surfaced in the docs, not a check. A fixture can land without one (draft/PID-less fixtures routinely do). This used to be an advisory warning; it was removed because it re-flagged every un-run fixture in the repo on every e2e PR — pure noise. The unresolved-draft warn above avoids that trap by firing only on fixtures the PR itself committed a run for.

The e2e `.ann.json` is written by the `/grade-e2e-run` skill (blind grading), **not** the CRUD UI — see the "never hand-write" note above, which is scoped to *unit* annotations.

Each e2e run also leaves a readable `reports/run-<ts>.txt` beside its log (gitignored; `make e2e-report` backfills; newest five per fixture kept): every helper's cost, time and busiest moment, then a summary. `make e2e-compare TEST=<slug>` writes two runs side by side to `comparison/NN_comparison.txt`. Both **withhold the verdict, recall and per-finding results until graded** — a comparison until *both* runs are — because they sit in the folder the blind grader works from (`e2e-test-spec.md` §7.4).

## Model Pinning

Which model and effort each thread of a unit run uses:

- **The main thread** of every suite (a `SKILL.md` suite's skill, an agent-keyed suite's dispatcher or router) runs `packages/engine/plugin/main-thread.json`'s model and effort (`harness/main_thread.py`), passed as `--model` / `--effort`, the same setting the hosted alpha and beta run. A skill cannot set its own. `run_tests.py --model` overrides the model for a run.
- **An agent** runs as a subagent on its own `model:` and `effort:` lines, which the CLI applies and which outrank the session's effort. Every agent names both (`tests/packaging/agent-model-effort.test.ts`).
- A shell with `CLAUDE_CODE_EFFORT_LEVEL` set refuses to run (`harness.auth.env_for_sdk`): that variable outranks both.

The envelope `model` field is always the harness default. Read `runs[].main_thread.models` / `runs[].subagents[].models` for what ran: `make unit-compare` prints both per test and names a move in either as a differing setting.

`judge_model` is stamped on each run log at the envelope (required by issue #2479). This reverses the earlier "project-global, not per-run-versioned" rule: a judge-model bump is now a dated field on the artifact rather than a date we have to look up elsewhere, so a regrade or a mixed-era comparison can tell which model graded which log. The field is optional on the schema — logs committed before the field was added simply omit it, and the writer emits the key only when non-empty so historical bytes don't gain a stray `null`.

Judge temperature is pinned to 0 (`harness/judge.py::JUDGE_TEMPERATURE`) — project-global, not recorded per run. Adopted 2026-07-16: grades drawn before that date (at the API default of 1.0) are not comparable to grades after it.

## What This Framework Does NOT Cover

- MCP tool code correctness (use Vitest in `packages/engine/mcp-server/tests/`)
- Description optimization (automated, see `docs/skill-mcp-testing-plan.md` Appendix C)
- Grading prompt optimization (automated, see same)
- Network/integration testing of MCP tools (use `packages/engine/mcp-server/dev/try-*.ts`)

## Eval vs production parity

The harness is deliberately *not* a perfect reproduction of how skills run in Cowork. A passing eval suite does not guarantee identical production behavior. The known divergences:

- **`setting_sources=["project"]`.** Production loads `["user","project"]`. Eval omits `"user"` so a developer's `~/.claude/skills/` doesn't contaminate routing tests.
- **Non-parameter arguments are refused, as production refuses them (#3947).** Before every mock tool call — fixture-backed, live and `person_quality` alike — the mock runs the COMPILED `rejectUnknownArgs` (`build/utils/unknown-args.js`), the same function `server.ts` runs at dispatch, and on a refusal returns `server.ts`'s envelope without running the handler. The call is logged `matched.kind: "unknown_args_refused"` and raises its own warning kind, because **no fixture can cover a refused call** — the guard runs before any predicate lookup, so the "add an mcp_fixture" advisory would send a reviewer after a fix that does not exist. The key check is never re-implemented in Python and `ACCEPTED_ALIASES` is never copied here (lead, 2026-10-29); the guard reads the model's OWN args, never the post-injection copy, because `project_list` and `convert_calendar` do not declare `projectPath`. A missing build or a node fault fails OPEN with a warning, so one broken install cannot abort every suite. **A suite that starts going red because its agent sends a stray key is a real finding — file it against that skill rather than loosening the guard.** Gap 2 — a key a handler reads that is on neither the schema nor `ACCEPTED_ALIASES` — stays unguarded by ruling.
- **A `record_search` birth range that excludes a candidate already found is refused, as production refuses it (#4580).** Before any predicate lookup, for a `record_search` with a `projectPath`, the mock runs the COMPILED `candidateExclusionRefusal` (`build/utils/candidate-exclusion.js`), the same function `recordSearchTool` runs before any request, against the workspace's own `research.json`, logged sidecars and tree. A refused call returns the refusal as an `is_error` envelope, runs no fixture, and is logged `matched.kind: "candidate_excluded_refused"`. It raises no warning of its own and is kept out of the `uncovered_tool_call` shortfall, because no fixture can cover it; the eval UI labels it "candidate excluded refused". The rule's conditions are in `docs/specs/record-search-tool-spec-v2.md`, "A birth range may not exclude a candidate already found". A missing build or a node fault fails OPEN with a warning, as the unknown-argument guard does.
- **No `temperature=0` on the skill run.** The installed `claude-agent-sdk` doesn't expose a `temperature` field, so the skill under test samples freely and variance leaks into single-run outcomes. The judge *is* pinned (see "Model Pinning"), so this jitter is the skill's behavior, not its grade. **It is the reason a test can flap, not a reason to accept one that does** — a test that only passes on some samples is under-specified, and the fix is to sharpen it (rubric wording, `judge_context`, a deterministic validator), not to average it away. A test file's `runs_per_test` cannot be bumped — the schema pins it to 1 — but `run_tests.py --runs-per-test N` overrides it at the CLI for a scratch (non-releasable) run, the deliberate way to expose a flapping test rather than to average its grade.
- **Mock MCP server.** Production hits real APIs; eval hits in-process mock responses from `eval/fixtures/mcp/`. Argument-quality grading is approximate. What the mock does *around* a canned response is production's own compiled code, not a Python restatement of it: `record_search` / `fulltext_search` responses are staged through `stageSearchResults` and then compacted through `compactStagedRecordSearch` / `compactStagedFulltextSearch`, so the agent is handed the slimmed shape production sends rather than the full fixture. `fulltext_search`'s `facets` are withheld unless the call sent `includeFacets`, as `fulltext-search.ts` adds them only then; that gate selects the response rather than transforming a staged one, so it is restated in Python and pinned to the TypeScript by `test_facets_gate_has_not_drifted_from_the_typescript_source` (#3973). Both tools' `query` is the call's own arguments, as production's `echoQuery` returns and stages it, never the fixture's recorded query: a fixture predicate matches a subset of the args, so a canned query misstated which filters were sent, and `research_log_append` wrote it into `research.json` whenever the agent omitted `query`. **Add a transformation to a search tool's post-staging path and it must be exported from `utils/staged-compaction.ts`, not mirrored here** — a mock that serves a field production strips grades triage against a shape production never sends (#1826, #2009). The same holds for a field production *adds*: `record_search`'s `surnameVariantHints` is computed by the compiled `surnameVariantHints` (`utils/surname-variant-hints.ts`) from the call's own arguments, inside the node process the call already spawns, and placed before `results` as production places it — never written into a fixture by hand, where it would show up on calls production answers without one (#3054).
- **Acquisition staging is mirrored for `record_read`, `person_read` and `image_transcribe`.** In production all three stage their payload when given a `projectPath` and return `staged.resultsRef` (`image_transcribe` also a digest; issues #2048, #2944). The mock stages a canned **live** `record_read` (one given `projectPath` and no `resultsRef`) through the same compiled `stageSearchResults` the search tools use, with the payload `record-read.ts` builds: `{ query: { recordId }, results: [{ recordId, gedcomx, indexFields? }] }` (`_stage_record_read` in `mock_mcp.py`). Without it no unit run could reach `extraction_append`'s code path. A canned fixture carries no `indexFields` unless its author adds them, so a multi-person record staged from one gets positional roles. A canned `person_read` fixture holds the FULL read; every model-facing call is served through the compiled `trimPersonReadForModel` (`_trim_person_read`: relatives' sources, `citation`, fact/name ids and a `place` equal to `standard_place` dropped) before it is staged, so one code path trims every fixture as production does (#4384); `project_create`'s stand-in reads the whole fixture, and a build that cannot be run warns and serves the untrimmed shape. It stages a canned `person_read` given a non-blank `projectPath` by calling the tool's own compiled `stagePersonRead` (`_stage_person_read`), so the envelope is not restated in Python; a node failure there leaves the canned response untouched rather than inventing a `stagingError`. A canned `image_transcribe` given a `projectPath` (`_stage_image_transcribe`) is built into the one-element page production stages, its text cleaned by the compiled `normalizeTranscription`, staged through the compiled `stageSearchResults`, digested by the compiled `transcriptionDigest`, and shaped by the compiled `compactImageTranscribeAnswer`, so the agent gets `staged`, `digest` and `found` as production returns them; the fixture keeps the full page. A canned page with no project (`_inline_image_transcribe`) goes through the same normalizer and compactor, so it comes back inline, bounded, and without `metadata`. The element's shape is restated rather than shared, and `test_mock_mcp.py` pins it. A `file` with no project is refused with production's message. Neither path nags about an acquisition file: the unlogged-search note and the retained-none warning are search-only in the engine too, so that half is at parity.
- **`project_create` reads its person from fixtures.** Production's `personId` mode reads FamilySearch itself, memory OCR included. The mock's dedicated handler (`_make_project_create_handler`) matches the id against the test's `person_read` fixtures and hands the compiled `runProjectCreate` an injected `readPerson` that serves the canned read, resolved to its first person; an empty place table is installed, so no lookup reaches the network. Everything after the read (the refusals, the build, the profile, the memory sources, the summary) is production's compiled code. An id with no fixture is a failed read, never a request. No source fetcher is injected, so a `fillRelativeSources` call is refused, and a canned read reports no relative skipped. A canned read carries no memory media type, so `_mock_memory_kinds` decides it from the shape: a source with `artifact_url` is a memory, a story when it has `text` and no `image_ref`, a document otherwise — which mislabels a transcribed PDF document as a story. The call-log entry records the canned read as `served_read` (`{fixture, response}`), so a validator can grade what reached the project against what the read held. Validators see the live call log; the committed run log does not keep the key (`_tool_call_entry` in `harness/orchestrator.py` copies only its listed keys), and the read is recoverable from the call's `personId` and the test's fixtures.
- **Test-only skills (`eval/skills/`).** A test-only skill (lead, 2026-09-30) exists only to drive a suite. The first is `extraction-append`, which calls `extraction_append` once and relays its summary, for the indexed-record suite. It lives outside `packages/engine/plugin/` because the hosted control plane and the e2e harness load the plugin **folder**, not the zip, so a test skill placed there would be live in real runs. `build_workspace` stages one **only for its own suite** (`suite=`). Staged everywhere, every other suite's tests would run with a skill production lacks. `tests/unit/test_test_only_skills.py` pins both directions.
- **`extraction_append` reads FamilySearch records from fixtures.** Production's `recordIds` mode reads each record live. The mock's dedicated handler (`_make_extraction_append_handler`) matches each id against the test's `record_read` fixtures, stages the canned response through `_stage_record_read`, and hands the compiled `runExtractionAppend` an injected `readRecord` that serves from them. Everything after the read (the resend skip, the log batch, the per-record writes, the summary) is production's compiled code. An id with no fixture is a `read_failed`, never a request.
- **Sandboxed workspace.** Production runs in Cowork's VM with its egress allowlist; eval runs in a tempdir on the host.
- **Concurrent execution.** Eval runs tests through a bounded thread pool *within a single invocation* (RAM-aware default ~1–8 slots — about one per 2 GiB, so a low-RAM box scales *down* instead of getting SIGKILLed, and an undetectable-RAM box runs serially; override with `--concurrency N`, or `--concurrency 1` to force serial). Tests are submitted **longest-first** (estimated from each test's `max_wall_clock_seconds` cap) so a long-pole test can't land in the last wave and stretch the makespan tail. To cover several skills, pass them to **one** invocation — `--skill a b c` (or `make eval-skill SKILL="a b c"`); each skill still writes its own releasable run log and they all share the one pool. **Still avoid running multiple `run_tests.py` invocations concurrently from the shell on one machine** — each spawns its own Claude Code SDK subprocess and the parallel memory pressure has been observed to trigger SIGKILL (`exit code -9`); the in-process pool (one invocation, many skills) is the safe way to parallelize. The retry mechanism recovers most transient stalls.

End-to-end fidelity testing happens via the layered testing playbooks in `docs/testing-guides/*.md`, not in this eval framework.

## Workflow

See "Run log naming" above for run logs and the active state, and `docs/per-pr-review-workflow.md` for the per-PR cadence (junior authors tests, runs harness, corrects LLM grades, submits PR; senior agrees or disputes the corrections and approves the PR).
