# Eval: lite runs, grading, skill cases and the comparison round

How we measure the genealogy MCP server: an **e2e lite run** asks one benchmark
question of Claude holding the server's tools (and, optionally, the plugin's skills),
and a genealogist **grades** its answer blind. A skill's **cases** check, after a change
to that skill, that Claude still loads it and still does what it teaches. The
**comparison round** runs the same research by hand with the MCP server and with a
browser, and records which did better.

Agent-facing conventions are in `eval/CLAUDE.md`. The full lite-run contract is
`docs/specs/e2e-test-spec.md` §17, and the skill-case contract is §18.

## Setup, once per machine

> **Do not clone the repo under a syncing folder** (OneDrive, Dropbox, Google Drive,
> iCloud Drive), including `Documents` and `Desktop`, which Windows 11 usually syncs
> to OneDrive. Setup fails partway, with errors that change on each retry. Clone to a
> plain local path such as `C:\src\`.

You need:

- **Python 3.12+** with [uv](https://github.com/astral-sh/uv).
- **Node.js 22.22.2+ on 22, 24.15+ on 24, or 26+** (23 and 25 are refused), with
  **npm 11.12 or a later 11.x**.
- **The Claude Code CLI** (`npm install -g @anthropic-ai/claude-code`). Run `claude`
  once to sign in. A run uses your Claude Code sign-in.
- **An Anthropic API key** for the judge, in `eval/.env`:
  ```
  ANTHROPIC_API_KEY=sk-ant-...
  ```
  `eval/.env` is gitignored. In a new git worktree run `make worktree-link` to link it.

**Windows:** double-click `eval\Setup.bat`. It checks Node and npm, installs uv, the
server's dependencies, the Claude Code CLI and the Python dependencies, builds the
server, and asks for your keys.

**macOS / Linux:** `make install`, then put the key in `eval/.env`.

## Running a lite test

| Step | Windows | macOS / Linux |
|---|---|---|
| Sign in to FamilySearch (the token lasts about a day) | `Login.bat` | `make e2e-login` |
| Check the machine is ready *(recommended)* | `CheckSetup.bat` | `make e2e-preflight` |
| See what a run would send, at no cost | `RunE2E.bat`, answer **Y** | `make e2e-lite-run TEST=<slug> DRY_RUN=1` |
| Run it (live FamilySearch, billed) | `RunE2E.bat`, answer **n** | `make e2e-lite-run TEST=<slug>` |
| Run it without the plugin's skills | in a cmd window in `eval\`: `set SKILLS=0`, then `RunE2E.bat` | `make e2e-lite-run TEST=<slug> SKILLS=0` |

A run writes `run-<ts>.json` and `run-<ts>.final-reply.md` under
`eval/runlogs/e2e-lite/<slug>/`. It ends one of three ways:

- **Graded** (exit 0): grade it next.
- **Ungraded** (exit 1): it ran but has no grade, because there was no reply, the
  machine slept, or the judge failed. Read the messages; if the machine slept, keep it
  awake and run again.
- **Never happened** (exit 2): nothing was written. Usually a sign-in, a wrong slug or
  a stale build. Fix it and run again.

On macOS and Linux, read the code from make's last line (`Error 1` or `Error 2`): `make`
itself exits 2 whenever the runner does not exit 0. The same holds for the skill cases
below.

### Grade it, then read it

1. In Claude Code at the repo root, run **`/grade-e2e-run`** and label each expected
   finding true, partial or false. It shows you only the question, the expected
   findings and the reply, and writes `run-<ts>.ann.json`. Never edit that file by hand.
2. Then read what the run found and why: the reply, then the judge's labels in
   `run-<ts>.json` (`docs/e2e-testing-guide.md`, Step 7). Read them after grading:
   reading them first anchors your grade. `/interpret-e2e-result` reads old-stack
   runs, not a lite run's reply.
3. Commit the run's `.json`, `.final-reply.md` and `.ann.json` together in one PR.

### Keep the machine awake during a run

If the machine sleeps partway, the run is stopped as `host_slept` and is not graded.

- **Windows:** `powercfg /change standby-timeout-ac 0`, or Settings → System → Power →
  "When plugged in, put my device to sleep → Never".
- **macOS:** `caffeinate -i make e2e-lite-run TEST=<slug>`.
- **Linux:** `systemd-inhibit --what=idle:sleep make e2e-lite-run TEST=<slug>`.

A closed laptop lid can still sleep: keep it open unless you are on power with an
external display.

## Running a skill's cases

Run these after any change to a skill under `packages/engine/plugin/skills/`.

| Step | Windows | macOS / Linux |
|---|---|---|
| Sign in to FamilySearch (the token lasts about a day) | `Login.bat` | `make e2e-login` |
| Run every case of the skill, with the skills and without them (live FamilySearch, billed: six runs a case, about a dollar a run) | `RunSkillCases.bat` | `make skill-cases SKILL=<skill>` |
| Run one case, with the skills only | | `make skill-cases SKILL=<skill> CASE=<case> BASELINE=0` |

It prints a table of each case's checks and ends each case one of four ways:

- **`PASS`** (exit 0 when every case passes): copy the table into your PR.
- **`FAIL`** (exit 1): with the skills, fewer than two runs of three loaded the skill
  and passed every check. Each run's tool calls are in `traces/` under
  `eval/runlogs/skill-cases/<skill>/<time>/`.
- **`NO LIFT`** (exit 1): the runs without the skills passed too, so the case does not
  test the skill.
- **`NO BASELINE`** (exit 2): runs without the skills ended in an error, so nothing was
  compared. Run the cases again.

Any other exit 2 means the cases never ran: usually a sign-in or a wrong skill name. The run's
files are never committed. Writing a case: `docs/comparison-testing-guide.md`, "Adding
or improving a skill".

## Authoring a fixture

A fixture is a folder under `eval/tests/e2e/<slug>/`: the research question, a
starting tree with the answer stripped out, and the findings a good answer recovers.

1. In Claude Code at the repo root, run **`/author-e2e-fixture`** and give it a
   deceased person's FamilySearch ID. It snapshots the tree, strips the part you pick
   and writes the fixture.
2. Check it: `ValidateFixture.bat` (`make e2e-validate TEST=<slug>`). Resolve every
   `WARN`.
3. Run it once as above, grade it, and commit the fixture with its run.

Assigned a draft "record hint" fixture instead? Run **`/resolve-record-hint`**.
The full how-to is `docs/e2e-testing-guide.md`.

## The comparison round

Each comparison test is a GitHub issue, run by hand in Claude Desktop: once with the
Genealogy Research server and once with a browser. The setup and the steps are in
`docs/comparison-testing-guide.md`. When the issue is closed, a developer copies it into
the repo with `make comparison-import ISSUE=<n>`, which writes
`eval/runlogs/comparison/<test>/<date closed>/`.

## For developers

- `make harness-test` runs the harness's pytest suite; `make harness-lint` checks for
  undefined names.
- `make e2e-calibrate` (`RunCalibration.bat`) measures the judge against the committed
  annotations.
- `make e2e-lite-grade RUN=<run-<ts>.json>` grades an old-stack run from its final
  reply, so it compares with a lite run on the same footing.
- The old stack's committed runs in `eval/runlogs/e2e/` are the baseline. Nothing on
  main writes there; old-stack runs are made from a worktree at the `old-server` tag
  (`docs/old-server.md`).

## Related docs

- `docs/specs/e2e-test-spec.md`: fixture format, judge contract, §17 lite runs.
- `docs/e2e-testing-guide.md`: authoring and running a fixture.
- `docs/comparison-testing-guide.md`: the comparison round, and how to add or improve a skill.
- `scripts/windows/README.md`: the developer-side Windows wrappers.
