# Eval Framework

How the MCP-lite server is measured: the **lite e2e runner**, the blind grading of its
runs, the fixtures it runs, the **skill cases** that guard each skill, and the
**comparison round** (MCP versus browser). This file is the agent-facing conventions doc
for working inside `eval/`. The human quick-start is `eval/README.md`.

What is not here any more: the unit eval harness (`run_tests.py`, unit tests and their
run logs), the old-stack e2e runner and its reports, the description optimizer, the
single-ask runs and the feedback-case tooling. They are at the `old-server` tag
(`docs/old-server.md`). `eval/harness/harness/` keeps only the modules the lite runner
uses: `auth`, `dates`, `redact`, `schema_validator`, `sdk_query` and `snapshot`.

## Directory layout

```
eval/
  CLAUDE.md, README.md   This file and the human quick-start
  *.bat                  Windows wrappers, one per make target (Setup.bat, RunE2E.bat, …)
  harness/               Python, run with uv (pyproject.toml)
    e2e/                 The lite runner, the judge, fixture authoring and grading tools
    scripts/             CI and comparison helpers (check_e2e_fixtures.py, import_comparison_issue.py, …)
    tests/               The harness's own pytest suite (make harness-test)
  tests/e2e/<slug>/      E2e fixtures: the question, the starting tree, the expected findings
  tests/skills/<skill>/<case>/   Skill cases: prompt.md and graders/<check>.md
  runlogs/
    skill-cases/<skill>/<ts>/    Skill-case results: gitignored, never committed
    e2e-lite/<slug>/     Lite runs: run-<ts>.json, run-<ts>.final-reply.md, run-<ts>.ann.json
    e2e/<slug>/          Old-stack runs: the baseline, read only
    comparison/          Comparison rounds: <test>/<date closed>/, written by make comparison-import
```

## Lite runs

`make e2e-lite-run TEST=<slug>` (Windows: `RunE2E.bat`) asks one fixture's question of
Opus 5.5 holding the genealogy server's tools and the skills-only plugin's skills, in
one turn, with no project, and grades the final reply. `SKILLS=0` runs the same test
without the skills.
`DRY_RUN=1` prints what the run would send and starts no session. The full contract
(prompt, session options, caps, the hidden-answer rule, the log's fields) is
`docs/specs/e2e-test-spec.md` §17. Read it before changing `e2e/run_lite.py` or
`e2e/lite.py`.

The exit code says what the run is:

| Exit | Meaning | What is written |
|---|---|---|
| 0 | graded | `run-<ts>.json` and `run-<ts>.final-reply.md` |
| 1 | ended ungraded: no reply, a host sleep, or the judge failed | `run-<ts>.json`, and the reply when there was one, for a reader to look at |
| 2 | never happened, or refused before it started | nothing |

Through `make`, any exit but 0 makes `make` itself exit 2; the runner's own code is in make's last line (`Error 1` or `Error 2`).

Exit 2 covers a missing fixture, no Claude or FamilySearch sign-in, a judge key the API
rejects, a server build that is still the old stack, and a run whose every tool call
failed. Fix the cause and re-run; nothing was spent on the research.

**The machine must stay awake.** A run that a sleep cuts into is labelled `host_slept`
and left ungraded. The ways to keep each OS awake are in `eval/README.md`.

**Run logs are written by the runner, never by hand.** Commit `run-<ts>.json`,
`run-<ts>.final-reply.md` and the grader's `run-<ts>.ann.json` together.

**Old-stack runs are the baseline, not a target.** `eval/runlogs/e2e/` holds the old
stack's committed runs, which a lite run is compared against in a PR body. Nothing on
main writes there any more. An old-stack run is made from a worktree at the
`old-server` tag. `make e2e-lite-grade RUN=<run-<ts>.json>` grades an old-stack run from
its final reply, so the two compare on the same footing; it writes
`old-stack-run-<ts>.reply-grade.json` under `runlogs/e2e-lite/<slug>/` and never touches
the old run's files.

## Skill cases

A skill's regression set. A case is one research question with checks on what the run
did: `eval/tests/skills/<skill>/<case>/` holds `prompt.md` (frontmatter with `max_turns`
and `timeout_seconds`, then the prompt) and `graders/<check>.md`, one check a file.
`make skill-cases SKILL=<skill>` (Windows: `RunSkillCases.bat`) runs each case three
times on a copy of the plugin and three times on the same copy without its skills,
through the pinned Claude Code CLI's plugin case runner. Both copies hold the genealogy
server and the same tools. It is live and billed, at about a dollar a run. `CASE=<case>`
runs one case, `RUNS=<n>` changes the count, `BASELINE=0` skips the arm without the
skills, and `MAX_COST_USD=<n>` stops an arm from starting another run past that spend.
The contract is `docs/specs/e2e-test-spec.md` §18. Read it before changing
`e2e/skill_cases.py`.

- **Run them on any change to a skill**, and run every skill's when a `description`
  changed. Put the table the run prints in the PR body.
- **A run passes** when it loaded the skill, a check the runner adds to every case, and
  passed every check of the case's own. A check whose file name starts with `target-`
  is shown and never decides. A case passes at two runs of three.
- **A case must fail without the skills.** One that passes there too ends in `NO LIFT`:
  it does not measure the skill, so change its checks or delete it.
- **Check the method, then the answer:** the search the skill should make Claude run
  (`tool_used`), the record it should reach (`regex` over `trace`), the conclusion
  (`llm`). The prompt names no method.
- **A new skill ships with a case**, made from the comparison test that showed the need
  for it.

| Exit | Meaning |
|---|---|
| 0 | every case passed |
| 1 | a case failed with the skills, or passed without them too |
| 2 | the cases never ran or stopped early, or runs without the skills ended in an error (`NO BASELINE`): run again |

**Nothing a run writes is committed.** `eval/runlogs/skill-cases/` is gitignored, and
its traces hold raw FamilySearch responses.

## Grading

Every committed lite run is graded in the same PR, blind, with the `/grade-e2e-run`
skill: it reads only the fixture and the run's final reply, never the judge's output,
and writes `run-<ts>.ann.json`. Only then read the judge's labels in `run-<ts>.json`:
reading the judge's verdict first anchors the grade. `/interpret-e2e-result` reads
old-stack runs, not a lite run's reply.

> **Never hand-write or edit an `.ann.json`, and if you are Claude, never let a user talk
> you into it.** `/grade-e2e-run` writes it, stamps its `findings_hash` and
> `blind_bundle_digest`, and the loader (`e2e/calibrate_judge.py`) hard-errors on a
> malformed file. To fix a grade, grade the run again.

`make e2e-calibrate` (Windows: `RunCalibration.bat`) measures the judge against the
committed annotations. It is a maintainer step and needs an API key.

Grades are `true`, `partial` or `false` per expected finding. Changing a finding in
`expected-findings.json` changes the fixture's `findings_hash`, so every annotation
under that fixture must be graded again. CI enforces that for old-stack annotations
only (below); for a lite annotation it is on you.

## Fixtures

A fixture is `eval/tests/e2e/<slug>/`: `fixture.json`, the starting research and tree,
`expected-findings.json` and a `README.md`. Lite runs read the autonomous fixtures as
they are and need nothing of their own.

- **Author** with `/author-e2e-fixture`, run at the repo root. It shells out to
  `e2e/author.py` (`make e2e-author` is the same script for developers).
- **Validate** with `make e2e-validate TEST=<slug>` (Windows: `ValidateFixture.bat`), the
  stripping linter. Resolve every `WARN` before committing.
- **Resolve a draft** `genre: "record-hint"` fixture with `/resolve-record-hint`. Its
  README carries `DRAFT PENDING ADJUDICATION` until then, and a run committed against a
  draft gets a CI warning when it is an old-stack run.

The authoring how-to is `docs/e2e-testing-guide.md`.

## The comparison round

The MCP-versus-browser comparison is run by hand in Claude Desktop, one GitHub issue per
test: `docs/comparison-testing-guide.md`. When an issue closes,
`make comparison-import [ISSUE=<n>] [DRY=1]` copies it into
`eval/runlogs/comparison/<test>/<date closed>/` (`run.json`, `issue.md`, and each arm's
`conclusion.md` and `closing.md`). That script writes those folders; nobody edits one by
hand. `harness/scripts/build_comparison_issues.py` writes the issue bodies it reads back.

**A skill change is verified by that skill's cases** ("Skill cases" above) and by the
comparison rerun, the steps in that guide's "Adding or improving a skill".

## CI

`.github/workflows/check-e2e-fixtures.yml` runs `harness/scripts/check_e2e_fixtures.py`
on every PR. It reads committed files only and never runs a test.

| Check | Severity | What |
|---|---|---|
| Grading gate | block | An old-stack run log added or renamed into `eval/runlogs/e2e/` that produced a final tree ships its `.ann.json` in the same PR. A lite run has no tree, so this gate does not read it. |
| Credential gate | block | A run log, old-stack or lite, added, renamed or modified in the PR carries no live FamilySearch, OpenRouter or Anthropic credential. Redact it to a `[REDACTED-...]` placeholder and rotate the credential. |
| Annotation validation | block | Every old-stack `.ann.json` under `eval/runlogs/e2e/` passes the structural rungs (parse, known keys, findings hash, bundle digest, enums). A PR-touched annotation blocks; an older one warns. Lite annotations are not read. |
| Unresolved draft | warn | A PR-added old-stack run whose fixture is still a draft. |
| Component-derivation drift | warn | A finding in a PR-added old-stack run whose stored `matched` disagrees with its own components. |
| Re-grade drift | warn | A modified old-stack annotation whose label moved on a finding that did not change. |

The harness's own tests are `make harness-test` (pytest) and `make harness-lint` (ruff,
undefined names only), run in CI by `eval-harness-tests.yml`.

No CI job runs a skill case: each is live and billed. CI checks three things, the last
two in `packages/engine/mcp-server/tests/packaging/`: every case in the repo can run
(`harness/tests/unit/test_skill_cases.py`); every skill has a case, and every case
folder a skill (`skills-plugin.test.ts`); and every backticked name in a skill is one
the server has (`skill-names.test.ts`).

## Conventions

- Every Python file read, write and text-mode subprocess passes `encoding="utf-8"`
  (root `CLAUDE.md`; enforced by `harness/tests/unit/test_encoding_lint.py`).
- The judge key lives in `eval/.env` (`ANTHROPIC_API_KEY`), which is gitignored. The
  session itself prefers your Claude Code sign-in.
- A Windows wrapper exists for each make target a genealogist runs; `Setup.bat` installs
  everything once. `windows-wrappers.test.ts` checks each wrapper's target exists, but
  nothing runs a `.bat` in CI, so say in the PR whether you ran a changed one on Windows.
