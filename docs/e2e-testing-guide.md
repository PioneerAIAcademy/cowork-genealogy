# E2E testing guide: authoring, running and grading a fixture

How to work an end-to-end benchmark fixture: resolve one you've been assigned, or
author a new one from a FamilySearch person, then run it with the lite runner and
grade its answer.

| You want to… | Go to |
|---|---|
| The commands for running and grading, at a glance | [`eval/README.md`](../eval/README.md) |
| Fix a skill problem, whether you noticed it while researching or a run exposed it | [`comparison-testing-guide.md`](comparison-testing-guide.md), "Adding or improving a skill" |
| Look up an exact field, contract or enum | [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md), the authoritative format. This guide stays task-shaped and sends you there for reference detail. |

---

## The workflow at a glance

Which steps are yours depends on how you got here:

- **Assigned a fixture**: a GitHub issue titled "test `<slug>`", a draft record-hint
  fixture. Do steps **0, 1a, then 4 to 9**.
- **Authoring a new fixture**: a person you want to turn into a test. Do **every**
  step except 1a.

| Step | What you do | Where |
|---|---|---|
| 0 Branch | `git checkout -b <short-task-name>` | Terminal |
| 1 Choose your path | assigned a fixture: 1a; authoring a new one: 1b | Claude Code |
| 1a Resolve | `/resolve-record-hint`: verify the hint, write the truth | Claude Code |
| 1b Author | `/author-e2e-fixture`: pick a deceased, stable person | Claude Code |
| 2 Scope *(1b only)* | one question, 1 to 5 findings; keep the search anchors | Claude Code |
| 3 Validate *(1b only)* | check the answer is findable; `make e2e-validate TEST=<slug>` | Terminal |
| 4 Dry run | `make e2e-lite-run TEST=<slug> DRY_RUN=1`: see what the run will send, at no cost | Terminal |
| 5 Run | `make e2e-lite-run TEST=<slug>`: one live, billed run | Terminal |
| 6 Grade | `/grade-e2e-run`, **before you read anything else about the run** | Claude Code |
| 7 Read | the reply, the run log and the judge's labels | Claude Code |
| 8 When it fails | narration and tool calls first; rule out a tool failure | Claude Code |
| 9 Land | commit the fixture, the run and its grade; open the PR | Terminal / GitHub |

## The two places you'll work

| Place | What it is | You use it to… |
|---|---|---|
| **Terminal** | A plain shell where you type `make …`. On Windows, double-click the matching `.bat` in `eval\` instead ("Windows equivalents" below). | Validate, run, check |
| **Claude Code** | The **Code tab** of the Claude desktop app opened on your **repo root**, or `claude` in a terminal there. The `/`-commands below are repo-local skills under `.claude/skills/`, picked up automatically in this checkout and the same on every platform. | Author, resolve and grade |

## What a lite run is

A fixture snapshots a real, well-researched FamilySearch person's tree, strips a
focused subset (the "answer"), and records what was stripped as its expected
findings. A **lite run** asks the fixture's question of Opus 5.5 holding the
genealogy server's tools and the plugin's skills (`SKILLS=0` runs it without the
skills), in one turn, with no project and no files. The person tools answer from the
fixture's starting tree, and the tools that would read the answer off live Family
Tree are refused, so the model has to find it in records. A judge grades the model's
final reply against the expected findings, and you grade the same reply blind.

**Every run is live and billed**: FamilySearch, the model and the judge. The run log
records what it cost (`usage.total_cost_usd`) and how long it took
(`usage.duration_ms`). A fixture's `max_cost_usd` (default in `FixtureCaps`,
`eval/harness/e2e/lite_support.py`) only labels a run that spends past it;
`MAX_BUDGET_USD=<n>` (with `make` only) makes a hard stop. Run one fixture at a time.

This is a capability benchmark, not a regression suite: a skill's regression set is
its cases (`make skill-cases`, spec §18). The verdict measures *fact recovery, not
sound reasoning*, so don't quote it outside the team as proof that the model does
sound, verifiable GPS research. Full framing: spec §1.

The old stack's committed runs, under `eval/runlogs/e2e/`, are the baseline a lite
run is compared with. Nothing on main writes there any more (spec §1).

---

## Setup

Once per machine, follow `eval/README.md`, "Setup, once per machine". Then **run the
preflight**. It checks the FamilySearch sign-in, the built server, the judge's API
key, the harness's dependencies, **a live connection to the server**, the wiki and
population services, and **a live FamilySearch search**, so a setup gap fails here
instead of inside a billed run:

```bash
make e2e-preflight                # Windows: eval\CheckSetup.bat
```

If it flags something:

- **FamilySearch login**: `make e2e-login` (Windows: `eval\Login.bat`). The sign-in
  is shared by every run and lasts about a day, so this is **once a day**, not once
  a run.
- **Built MCP server**: `make engine-build` builds it (Windows: `eval\BuildMcpb.bat`
  builds it and packs the `.mcpb`). A build older than the source is flagged too.
- **MCP server connects**: this one quotes the server's *own* error text, so read it
  before doing anything else. **Do not start a run while it is red**: a run with no
  genealogy server ends `mcp_unavailable` and writes nothing.
- **Wiki + population services**: a WARN means the wiki-query-api or the Pop Stats
  API is unreachable from this machine. It never blocks a run, but a run without
  them gives a thinner locality answer, silently. Report it before you spend money on
  a run.
- **Harness deps synced**: `cd eval/harness && uv sync`.
- **FamilySearch search**: a FAIL means record searches are broken on this machine
  right now. "FamilySearch's firewall blocked the test search (403)" is specific to
  this machine and network; "FamilySearch session was rejected (401)" means run
  `make e2e-login` again. A WARN means the search timed out or the server could not be
  started: try again.

---

## Step 0: Branch (Terminal)

One task, one branch, always cut from an up-to-date `main`: you open a PR from it at
the end. Name it with a few hyphenated words describing the task, with no slashes and
no timestamps.

**Terminal:**

```bash
git checkout main && git pull
git checkout -b spriggs-parents-fixture
```

**GitHub Desktop:** Current Branch dropdown → select **main** and **Fetch/Pull** →
**New branch…** → name it → base it on `main` → **Create branch**.

Everything the rest of this produces (the fixture files, the run log, the grade)
lands on this one branch.

## Step 1: Choose your path (Claude Code)

- **Assigned a fixture?** A GitHub issue titled "test `<slug>`" means the fixture
  already exists, drafted from an unverified FamilySearch record hint. Go to
  **Step 1a**.
- **Authoring a brand-new fixture?** A person (or research document) you want to turn
  into a test. Go to **Step 1b**.

## Step 1a: Resolve an assigned fixture (Claude Code)

**What this is.** The fixture's answer was never in the FamilySearch tree. It lives in
a historical record that FamilySearch's own hinting matched to the tree person with
*unverified* confidence, and about half of those matches are wrong. Your job is to
decide whether this one is true, and leave the fixture stating what you found instead
of the raw hint.

**Start from the GitHub issue, not the fixture folder.** It links the two things you
need: the **tree person** on familysearch.org, and the **hint record** that was matched
to them.

**Do the research, in this order:**

1. **Open the tree person first** and read the sources already attached to them.
   That's the baseline the hint has to be consistent with, and it's how you catch a
   hint that is really just a re-indexing of a source the person already has.
2. **Read the fixture's README**, "Notes for reviewers" section, for what the original
   author already found (the tree's existing sources, the match-strength argument for
   and against).
3. **Open the hint record** and look for corroborating or contradicting evidence, the
   same way you would for any genealogical proof.

**If you read an image rather than taking the index's text, check that reading
against the index before you trust it.** This covers any image you read during this
research, not only the hint record's, and any reader: `image_read`, another model, or
you reading the scan by eye.

1. Before reading the entries you care about, read **two other entries on the same
   page** that the FamilySearch index already holds. Compare child, father, mother and
   date.
2. **Both match:** the reading is licensed for those fields. **Either one differs:**
   discard everything that transcription read from the page. Don't correct it and
   carry on.
3. **The page has fewer than two other indexed entries:** the reading is unlicensed.
   Say so in the README, and don't fall back to trusting it.
4. **Farm, residence and occupation are not covered.** A passing check does not
   license those words; the index usually has no farm column to check them against.
   Confirm them from a separate indexed source, such as a church-census household
   placing that person on that farm.
5. **A sharper image is not the fix.** On issue #2308 a full-resolution scan of one
   page still gave different wrong answers.

Name the two entries you checked, and whether they matched, in the README.

**If the reading is what settled the identification, the fixture declares it.** Set
`"image_basis": true` in `fixture.json` and put the record's image ark
(`ark:/61903/3:1:` or `3:2:`, not the `1:1:` index form) in an `expected-findings.json`
`supporting_sources` entry: `make e2e-validate` hard-fails an `image_basis: true`
fixture that cites only index arks. Leave the flag off when the indexes alone were
enough; the README image ark you cite for a reviewer does not, on its own, satisfy the
flag.

**Retrieval may be tool-assisted; the identity judgement may not.** You can use the
`packages/engine/mcp-server/dev/try-*.ts` scripts against live FamilySearch
(`make e2e-login` first, or `eval\Login.bat` on Windows) for collections search,
record search, record read and image read. What no tool decides is whether the hint
record concerns the tree person: that is the human GPS work the benchmark exists to
measure. Say in the README which you used. Spec §3.6 carries the decision. **Ask a
genealogist for a second opinion** if the call is borderline; don't guess alone.

**Write the outcome with the skill; don't hand-edit the fixture files:**

```
/resolve-record-hint
```

Give it the issue (number or URL) or the slug. It asks what you found, writes the
fixture files, and validates the result. It also asks, separately from the outcome,
whether the hint persona is the tree person (same, different or unresolved) and writes
that with the persona's ark to `fixture.json`'s `hint`, which `make matcher-accuracy`
scores when the verdict is same or different (spec §3.6.2). The three outcomes:

1. **The hint is right**: the fixture's expected findings stay as they are.
2. **The answer is something else**: the skill rewrites the fixture's expected findings
   to the correct answer.
3. **The hint is wrong, and no other record answers the question**: the skill turns
   the fixture into a restraint test. The model must *not* assert the wrong claim, and
   must document the negative conclusion.

Once the skill hands off, go to **Step 4**. Steps 2 and 3 don't apply here: nothing
was stripped, and the skill already validated.

> Worked examples of this genre already resolved and run end to end:
> `eval/tests/e2e/creszentia-haas-birth/` (false hint, real answer found),
> `eval/tests/e2e/antonio-lucas-spouse/` (false match, `avoid` + `required` pair) and
> `eval/tests/e2e/chresten-nielsen-daughter/` (re-adjudicated after a graded run). To
> re-derive the resolved set, normalise both greps to directories first. One prints
> `<dir>/fixture.json` and the other `<dir>/README.md`, so comparing them as-is reports
> every fixture as differing:
>
>     comm -23 <(grep -rl '"genre": "record-hint"' eval/tests/e2e/*/fixture.json | xargs -n1 dirname | sort) <(grep -rl "DRAFT PENDING ADJUDICATION" eval/tests/e2e/ | xargs -n1 dirname | sort)

## Step 1b: Pick a person and author a new fixture (Claude Code)

**The normal path is one command.** From a Claude Code session at the repo root,
signed in to FamilySearch:

```
/author-e2e-fixture
```

Give it a FamilySearch PID. It snapshots that person's well-researched tree, prints an
index of every person, relationship, fact and source, and asks you to pick the subset
to strip. It then strips it, records the removals as expected findings, and writes the
files into `eval/tests/e2e/<slug>/`.

The judgment is yours; the mechanics are the skill's. What makes a person worth
choosing:

- **Deceased.** Required by FamilySearch's terms. This is *enforced*: the authoring
  tool refuses a person marked living, and refuses one whose `living` field is simply
  absent (absent is not deceased).
- **Stable.** Older records, settled profiles, not ones being actively edited.

`eval/tests/e2e/spriggs-parents-1898/` is the worked example to read alongside your
own: *"Who were the parents of Reuben Spencer Spriggs?"* (PID `L64C-QQX`, born 1898 in
Maddock, Benson County, North Dakota), where the stripped answer is his two parents and
the census sources naming them.

> There's a second, secondary path for when you have no FamilySearch access: building
> PID-less from a bundled research document, with a placeholder `source_pid` you
> resolve before landing. `/author-e2e-fixture` covers it; everything below applies
> unchanged.

## Step 2: Match the question to what you strip (Claude Code)

*(Step 1b only. Skip this and Step 3 if you came from Step 1a.)*

The research question is what the model receives. The stripping decides what it must
recover. They have to line up:

| Question | Strip |
|---|---|
| "Who were John's parents?" | Parent persons, parent-child relationships, and the sources attesting parentage |
| "When did Mary die?" | The death event, death facts, death sources |
| "Find John's other children." | *Some* children and their attesting sources |

Keep it small: one focused question, **1 to 5 expected findings**, not 30. The Spriggs
fixture strips five things (two parents, two parent-child relationships, the parents'
own marriage) and the two census sources that name them, while deliberately *keeping*
Reuben's birth, death, residences, obituary, burial, wife and children, so the model
has a strong anchor to search from.

**Leave the anchors in.** A fixture that strips both the answer and everything you'd
search from measures nothing but frustration.

### Author both positive and negative fixtures

- **Positive** (the default) tests **recall**: strip a fact, check it comes back.
- **Negative** tests **restraint**: a finding marked `polarity: "avoid"` names a
  plausible-but-wrong candidate the model should *not* conclude. It scores as matched
  when the model correctly declined. (`hole-parents-negative` is the worked instance in
  the repo.)

Negative fixtures are the only way this benchmark sees **over-claiming**, the failure
that matters most in genealogy. Aim for the suite as a whole to cover both, across a
spread of question types, eras and geographies. Details: spec §3.4.1.

## Step 3: Prove the answer is findable (Terminal)

*(Step 1b only. Step 1a's skill already validated for you.)*

Stripping your local copy isn't enough: **live FamilySearch still has the answer.** A
lite run refuses these tools for the whole run, because each would hand the answer
back without research:

```
person_search   person_record_matches   person_person_matches
record_person_matches   source_attachments   person_quality   tree_gaps
```

and `person_read`, `person_ancestors` and `person_warnings` answer from the fixture's
starting tree, not live Family Tree (spec §17.3). So the question you pick must be
recoverable through **records** the model can still reach:

| Route | How the model gets there |
|---|---|
| **Indexed records** | `record_search` then `record_read`: the default route |
| **Full text** | `fulltext_search` over unindexed books, deeds, probate, newspapers |
| **Images** | `image_search` / `image_read` on an unindexed film |
| **Indirect evidence** | Assembled from several sources (e.g. a marriage-record age, a census and a burial) |

**Off-FamilySearch sources don't count.** `external_links_search` finds *where* a record
lives (Ancestry, FindAGrave, a county archive), but the model has no browser and a lite
run hands it no documents, so a finding that only such a page supports cannot be
recovered in a lite run. A fixture's `provided-documents/` folder served the old stack's
runs and is not read (spec §2).

If the only route to the answer runs through the live tree, the fixture can't measure
anything and won't land.

**Then run the stripping linter**, the crux check:

```bash
make e2e-validate TEST=<slug>       # Windows: eval\ValidateFixture.bat
```

It **hard-fails (exit 2) only on structural problems**: a missing or unparseable file,
a schema violation, a dangling relationship endpoint or source `ref`. A `WARN` about a
finding's answer possibly still being present is for you to judge; sometimes it's a
legitimate name collision, not a real problem. Omit `TEST=` to lint every fixture.

Field tables, the hand-authoring path and the cascade rules: spec §2 and §3.

## Step 4: Dry run, before you pay for a run (Terminal)

See exactly what the run will send, at no cost:

```bash
make e2e-lite-run TEST=<slug> DRY_RUN=1     # Windows: eval\RunE2E.bat, answer Y
```

It prints the model, the tools, the refused tools, the budget, the caps, the prompt and
the skills the run would offer, and stops before any session starts. Check that the
prompt is the question you meant and that it names the right person's FamilySearch ID.
A dry run needs a Claude sign-in, since it builds the session's options, but no
FamilySearch one.

Asking the same question by hand in Claude Desktop is not a stand-in: nothing hides the
live tree there, so the model can read the answer straight off it.

## Step 5: Run it (Terminal)

One fixture at a time:

```bash
make e2e-lite-run TEST=<slug>               # Windows: eval\RunE2E.bat, answer n
make e2e-lite-run TEST=<slug> SKILLS=0      # the same test without the plugin's skills
```

On Windows, for `SKILLS=0`, open a command window in `eval\`, type `set SKILLS=0`, then
run `RunE2E.bat`. **Keep the machine awake** for the whole run (`eval/README.md`, "Keep
the machine awake during a run"): a run that a sleep cuts into is labelled `host_slept`
and left ungraded. `DENY=<tool>,<tool>` (with `make` only) refuses more tools for one
run.

A run writes `run-<ts>.json` and `run-<ts>.final-reply.md` under
`eval/runlogs/e2e-lite/<slug>/` and prints one line: whether it was graded, its tool
calls, time, cost and skills. It never prints the verdict, so you can still grade
blind. It exits:

- **0, graded**: grade it next (Step 6).
- **1, ungraded**: no reply, the machine slept, or the judge failed. The run log is
  written for you to read, with the reply when there was one; if the machine slept,
  keep it awake and run again.
- **2, never happened or refused before it started**: nothing is written. Usually a
  sign-in, a wrong slug, a stale build, or a person tool that answered from live
  Family Tree. Fix the cause and run again.

On macOS and Linux, read the code from make's last line (`Error 1` or `Error 2`):
`make` itself exits 2 whenever the runner does not exit 0. The full contract: spec §17.

## Step 6: Grade the run (Claude Code)

**Grade blind, before reading the result.** If you read the judge's labels first
(Step 7), your grade anchors on them and the calibration number becomes a rubber
stamp. Grade first, then read.

```
/grade-e2e-run
```

It shows you only the question, the expected findings and the run's final reply, never
`run-<ts>.json`, which holds the judge's labels. It writes `run-<ts>.ann.json` with your
label for each finding (`true`, `partial` or `false`) and stamps it. **Never edit that
file by hand**: to change a grade, grade the run again.

Every committed run is graded in the PR that commits it. CI enforces that for old-stack
runs only (the `check-e2e-fixtures` grading gate, spec §14); for a lite run it is on
you. CI does check every run log you commit for a live credential. Changing a finding in
`expected-findings.json` changes the fixture's `findings_hash`, so every grade under
that fixture must be done again.

Annotation format and how calibration uses it: spec §7.4. Judge calibration
(`make e2e-calibrate`) is the maintainer's step, run periodically. Contributors grade
runs and never run it, not even `--dry-run`: it reads every grade in the repo.

**Check CI's gates the way they work.** They read both commits' trees, so a run log or a
grade you have written but not committed does not count; run this after committing:

```bash
BASE_SHA="$(git merge-base origin/main HEAD)" HEAD_SHA="$(git rev-parse HEAD)" \
  python3 eval/harness/scripts/check_e2e_fixtures.py
```

Run it in Git Bash or WSL on Windows. `origin/main` must be the `main` you branched
from: if `origin` is your fork, use `upstream/main`. With `BASE_SHA`/`HEAD_SHA` unset it
prints `skipped` and exits 0: **a run with no env set is not a pass.** If it cannot diff
the two commits at all (an unfetched commit, or a directory that is not a repo) it
refuses with an `::error::`. For a PR that adds only lite runs it ends `E2E gates OK (0
added-or-renamed run log(s) checked; 0 of them newly added)`: that count is old-stack
run logs, and the credential gate has still read your lite ones.

## Step 7: Read the result (Claude Code)

Each run writes, under `eval/runlogs/e2e-lite/<slug>/`:

| File | What's in it |
|---|---|
| `run-<ts>.final-reply.md` | The model's final reply: what was graded |
| `run-<ts>.json` | The run log: the prompt, `tool_calls[]`, `narration[]` (the model's text between tool calls), `usage`, `aborted_reason`, the refused calls (`blocked_tree_reads`, `blocked_context_calls`), the skills offered and loaded, and the judge's output (`judge`). Field reference: spec §17.2 |
| `run-<ts>.ann.json` | Your grade, after Step 6 |

`/interpret-e2e-result` is written for old-stack runs: it reads a final tree, which a
lite run does not have. For a lite run, read the files yourself:

- **What it found**: read the reply against `expected-findings.json`, then
  `judge.per_finding` for the judge's label and reason on each finding. The verdict,
  `judge.verdict`, is `pass` when every required finding matched, `fail` when no
  required finding matched even partly, and `partial` otherwise.
- **Skills**: `skills_offered` lists the plugin's skills the session offered, and
  `skills_loaded` the ones the model loaded. A pass in a run where the skill never
  loaded says nothing about the skill.
- **Refused calls**: `blocked_tree_reads` lists every call refused by tool name, with
  `blocked_by` (`lite`, `deny` or `fixture`); `blocked_context_calls` lists calls to
  anything outside the run's tools. A model that keeps asking for a refused tool is
  trying to shortcut the research.
- **Why it stopped**: `aborted_reason` is empty for a run that ended on its own.
  Otherwise:

| `aborted_reason` | What it means |
|---|---|
| `max_tool_calls` / `max_turns` | It may be looping: look for repeated tool calls near the end |
| `max_wall_clock_seconds` / `sdk_stream_silence` / `no_progress_stall` | It ran out of time or stalled: the last `narration` entry shows where |
| `cost_cap` | It spent past the fixture's `max_cost_usd` (a label: the run is still graded), or `MAX_BUDGET_USD` stopped it |
| `error` | An SDK or runner exception: read the run log's `error` |
| `host_slept` | **The machine slept: an environment failure, not your fixture.** The run is not graded. Keep the machine awake and run again |

A run that never happened (`mcp_unavailable`, `lite_tool_surface`,
`tree_fixture_ignored`, `skills_unavailable`, or every tool call failing) writes no
files, and the terminal says why. Full contract: spec §17.2.

## Step 8: When it fails (Claude Code)

Read `narration[]` alongside `tool_calls[]` first; most failures are obvious from them.
Each narration entry carries `tool_calls_before`, the number of tool calls before it,
so the two replay as one trace.

**Rule out a tool failure before you blame the model or a skill.** A search that
returned little because it *failed* reads exactly like one the model never pushed on,
and "gave up early" is a common verdict. Scan `tool_calls[]` for failed (`is_error`),
timed-out or empty searches covering ground the model then treated as exhausted. (Live
instance: `record_search` timeouts, #1316.)

**The reply is what is graded.** A finding the model reached mid-run but left out of
its final reply (every text it wrote after its last tool call) is a miss, and so is one
the reply asserts without naming the record that shows it (spec §17.4).

**Compare with and without the skills.** `SKILLS=0` runs the same fixture without the
plugin's skills; a finding only the run with the skills recovers is the skills' work.

When it's a skill problem, the fix is
[`comparison-testing-guide.md`](comparison-testing-guide.md), "Adding or improving a
skill"; this guide doesn't repeat it. When it's a tool problem, start from the tool's
spec in `docs/specs/` and its `dev/try-<tool>.ts` script.

When a fixture's behavior shifts meaningfully, add a dated line to its `README.md`
saying what changed. The next person to run it reads that first.

## Step 9: Land it (Terminal / GitHub)

Commit the fixture directory and the run's three files (`run-<ts>.json`,
`run-<ts>.final-reply.md` and `run-<ts>.ann.json`) together, push the Step 0 branch,
and open the PR. Name the run's files: adding the whole run folder would also add any
other run in it, such as an earlier try or a `SKILLS=0` run, and CI does not check that
a lite run is graded. Commit another run only with its own grade.

**Terminal:**

```bash
git add eval/tests/e2e/<slug>/ eval/runlogs/e2e-lite/<slug>/run-<ts>.json \
  eval/runlogs/e2e-lite/<slug>/run-<ts>.final-reply.md eval/runlogs/e2e-lite/<slug>/run-<ts>.ann.json
git commit -m "e2e: add the <slug> fixture"
git push -u origin <your-branch>
gh pr create                            # or open the PR from GitHub's web UI
```

**GitHub Desktop:** make sure the repository picker says **cowork-genealogy**, tick the
fixture directory and the run's three files, type a summary, **Commit to
`<your-branch>`**, then **Push origin** and **Create Pull Request** (it opens GitHub in
your browser with the branch filled in).

**Commit a run your grade passes, from the branch you're landing.** Stripping proves the answer
isn't *in* the starting tree; only a run proves it's *recoverable from live
FamilySearch* (spec §14). If you fixed something in Step 8 and ran again, the earlier
run is stale: commit the new one. Landing a fixture without a run your grade passes is
a judgment call you should be able to defend in review.

> **Resolved a fixture to "the hint is wrong" (Step 1a)?** "Passing" means something
> different there: there's no fact to recover, so what you're looking for in the run is
> **restraint**. The model searched, came up empty (or found the same contradicting
> evidence you did), and said so instead of asserting the hint's claim. Read the reply
> for restraint, not recall, before committing the run.

---

## Windows equivalents

Every `make` target in the steps above has a batch file in `eval\`. Double-click one,
or run it from that folder; each prompts for what it needs instead of taking
`TEST=`-style arguments, and builds the MCP server first where that matters.

| Instead of | Double-click |
|---|---|
| `make e2e-preflight` | `eval\CheckSetup.bat` |
| `make e2e-login` | `eval\Login.bat` |
| `make mcpb` *(the `.mcpb` only)* | `eval\BuildMcpb.bat` |
| `make plugin` *(the plugin zip only)* | `eval\BuildPlugin.bat` |
| `make e2e-validate TEST=<slug>` | `eval\ValidateFixture.bat` |
| `make e2e-lite-run TEST=<slug>` | `eval\RunE2E.bat` |
| `make skill-cases SKILL=<skill>` | `eval\RunSkillCases.bat` |
| `make e2e-calibrate` *(the maintainer's step)* | `eval\RunCalibration.bat` |
| `git checkout -b <short-task-name>` | GitHub Desktop → Current Branch → **New branch…** |

The `/`-commands (`/author-e2e-fixture`, `/resolve-record-hint`, `/grade-e2e-run`) are
typed into Claude Code and are the same everywhere.

## Related docs

- [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md): the authoritative format: fixture
  fields, lite runs, the judges, calibration and skill cases
- [`eval/README.md`](../eval/README.md): setup, and the commands for running and
  grading
- [`comparison-testing-guide.md`](comparison-testing-guide.md): the comparison round,
  and "Adding or improving a skill"
- [`specs/schemas/research.schema.json`](specs/schemas/research.schema.json),
  [`specs/simplified-gedcomx-spec.md`](specs/simplified-gedcomx-spec.md): the schemas
  behind the starting state
