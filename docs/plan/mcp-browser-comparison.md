# MCP vs Browser Comparison Testing Plan

**Status:** running since 2026-12-07, when the first `Comparison test:` issues
were filed. The genealogists' setup and per-test steps are in
[`../comparison-testing-guide.md`](../comparison-testing-guide.md).

## Goal

We will show that a researcher who adds the Genealogy Research MCP server and its skills to Claude gets research at least as good as one whose Claude drives FamilySearch.org in a browser with nothing of ours, and that Claude then has little or no need to open FamilySearch.org. An agent should lose nothing by using the server instead of the website, and people will switch only if that is true, so the test has three goals:

1. **Coverage.** The MCP server offers every FamilySearch capability that agents use in the browser, or deliberately leaves one out for a stated reason. The measure is how often Claude still opens FamilySearch.org when it has the server.
2. **Quality.** Results with the MCP server are at least as good as results with the browser: correct people and records found, sound citations, no missed searches, comparable time and plan usage.
3. **Failure analysis.** Find where each approach fails, and improve the MCP server in those cases.

What is under test is the new lite server, plus each skill that earns a place beside it. The main model does all of the reasoning: there are no agents and no hooks. The browser arm is Claude with nothing of ours, so it has no server and no skills. The round starts with no skills at all, so its first results compare the tools alone with the browser.

This round is also the baseline for what comes back. A skill or a tool is added one at a time, and kept only if a comparison with and without it shows it helps (see "Adding things back").

## Test design

Each genealogist runs the same e2e test twice, once in each arm. Both runs use Claude Desktop with Claude in Chrome as the browser, so the only difference between them is the tools Claude uses for FamilySearch. In the MCP arm the website is not blocked: Claude is told to use the server's tools for FamilySearch, and each time it opens FamilySearch.org anyway is recorded.

|  | Browser arm | MCP arm |
| --- | --- | --- |
| Where it runs | Claude Desktop, new conversation with a new empty folder attached | The same |
| Genealogy Research server (the tester's own build of `main`, installed as a desktop extension) | Off | On |
| Genealogy Skills plugin (the tester's own build of `main`) | Off | On, once `main` has a skill |
| Claude in Chrome | On | On |
| FamilySearch | The website, with the genealogist's own login | The server's tools. The website is not blocked, and each visit is recorded |
| Other sites (Find a Grave, Ancestry, newspapers) | Claude in Chrome | Claude in Chrome |
| Model | Opus 5.5 at high effort | Opus 5.5 at high effort |
| Permission mode | Auto | Auto |
| Opening prompt | Shared prompt + "Use the browser for all research." | Shared prompt + "Use the Genealogy Research tools for FamilySearch and the browser only for other websites." |

Rules that keep the comparison fair:

- **Same question in both arms.** Claude does the research, so what matters is what Claude can see. One question per genealogist removes any difference in difficulty between two questions.
- **Each arm is told its tools.** The prompts share everything but one line. A visit to FamilySearch.org in the MCP arm then means the tools did not serve, not that Claude preferred the website.
- **The website is not blocked in the MCP arm.** A researcher who adds the server still has the browser. Each time Claude opens FamilySearch.org with the server on, the genealogist records the page and what Claude wanted there. Those visits are the coverage result.
- **The browser arm has none of our skills.** The tester removes the plugin and checks, before the run, that the conversation lists no genealogy skill. After the run Claude names every genealogy skill it had and every skill it loaded. Claude's own browser skill, `chrome-browser`, is expected. A browser run that names a genealogy skill does not count, and the import script refuses it.
- **The browser arm runs first.** The MCP arm saves what it finds to the tester's AI Research tree, which is public, so a browser run after it could open the answer. Tests run before 2026-12-15 alternated the order, and each issue's Run order line says which order its runs used.
- **No carry-over between runs.** Memory and past-chat search are off, the earlier plugin and the connector are removed, and each run gets its own new folder and conversation. Before any run of a test whose MCP arm has already run, the tester deletes the AI Research tree.
- **The genealogist does not steer.** They answer Claude's questions only from the issue, never from what the first run found, and they do not read the answer key until both runs are done.
- **Both arms see the same hints.** The website shows a pending record match as a hint only at 4 or 5, and `person_record_matches` returns a pending match only at 4 or 5 too. Each test was drawn from a match FamilySearch scored 3, which neither arm sees. FamilySearch has added matches since: read live on 2026-12-06 (`packages/engine/mcp-server/dev/measure-comparison-hints.ts`), 19 of the 103 tests have a hint at 4 or 5 to a record the key's counted finding cites, and 3 more have one to a record the key calls wrong. Both arms see those.
- **The answer keys stay out of reach.** They are public, in each issue and in this repository. Each run ends with Claude listing the websites it opened and any github.com page its searches turned up. A run that opened github.com, or whose searches turned up a github.com page, does not count, and it runs again. Every run's prompt asks Claude to put github.com in its search tool's blocked domains and to add -site:github.com to any search it types into a search engine. On 22 Dec 2026, "-github.com" and "-site:github.com" in a query each let a test's own issue through the search tool at least once, and the blocked domain kept it out in all three tries.
- **Nothing changes in Family Tree.** The prompt says so. The MCP arm saves what it finds to the tester's own AI Research tree with the `user_tree_*` tools, which is expected. Nobody asks it to, and after each MCP run the tester comments on the issue whether it saved and whether it kept a note. Both arms run in the Auto permission mode, where Claude acts on its own and pauses to ask if anything looks unsafe. The genealogist watches, and stops Claude if it starts an edit to the Family Tree. After each arm the genealogist reads the person's Latest Changes; a change made during the run is undone, and that run does not count.
- **Same browser.** Both arms use Chrome through Claude in Chrome. A run in which Claude Desktop's built-in browser opened does not count, because that browser is not signed in to anything. The built-in browser stays on for the organization: the tester's setup check and this rule keep it out of a run.
- **Same ending.** Both runs end with Claude writing conclusion.md in its folder, and then closing.md: its answers to that arm's closing questions, which cover the skills it loaded, the websites it opened and the other tree persons its conclusion uses, and in the MCP arm the server build and each problem Claude had with a tool. All four files are attached to the issue, so the two results sit side by side.

## Choosing tests and creating issues

The repo has 186 tests in eval/tests/e2e: 114 record-hint and 72 strip (29 marked strip, and 43 with no genre, which is strip by default). By difficulty, 19 are easy, 83 medium, 25 moderate and 59 hard.

### Which tests qualify

1. **Only the record-hint tests.** Both arms research live FamilySearch: the browser sees the live tree, and so does the server. A strip test removed the answer from the starting tree, but the answer is still in the live tree.
2. **Check the record-hint tests for drift.** In a record-hint test, the answer was never in the tree. But someone may have fixed the live tree since the test was captured. Read each test's person from the live tree. Drop the test if the person was merged into another, or if the person's own page now holds the answer or the wrong answer the hinted record suggests. The check dropped 11 of the 114, which leaves 103:

   | Why dropped | Tests |
   | --- | --- |
   | The person was merged into another | `gust-huhtala-spouse`, `ignacio-alvarado-daughter`, `katherine-smith-birth`, `mari-nagy-marriage`, `maria-stockburger-son`, `susanna-dawson-marriage` |
   | A record the key cites is now attached to the person | `joao-sousa-death` |
   | The person's page now shows the wrong match the hinted record suggests | `nancy-davis-marriage`, `robert-lord-children`, `thomas-hanrahan-marriage` |
   | The person's page now holds the fact that decides the answer | `marie-badoux-daughter` |

   A test stays when its answer is on another Family Tree person, such as a duplicate of the test's person. That person is in the live tree both arms research, and finding them is part of the research. The arms need not be shown the same possible duplicates: `person_person_matches` may list more of them than the website does, and that counts for the tool. Each arm's `closing.md` names the other tree persons its conclusion uses and how it found them. Fifteen tests are known to be in that state, from a read of the live tree on 2026-12-06 (`packages/engine/mcp-server/dev/measure-comparison-answer-holders.ts`):

   | Where a finding the key counts is | Tests |
   | --- | --- |
   | On a possible duplicate that FamilySearch lists at confidence 5 (`/platform/tree/persons/<id>/matches`) | `asgeir-brinjolfsson-birth`, `claudia-almada-birth`, `francis-fisher-spouse`, `heinrich-dewus-children-death`, `nicolas-uhres-birth`, `pierre-tullier-son`, `rafael-reyes-daughter` |
   | On a possible duplicate that FamilySearch lists at confidence 3 or lower | `pedro-chaves-spouse`, `victoriano-macatangay-parents` |
   | On a relative, or on a duplicate that FamilySearch does not list | `adelaida-martinez-mother`, `elsa-heikkinen-birth`, `manuela-abarca-son`, `paerai-teupooihi-spouse`, `pierre-desobry-spouse`, `william-mcallister-son` |
3. **Size each test for one sitting.** Each arm should finish in about 2 hours or less.
4. **Every qualifying test gets an issue.** Issues are unassigned, and a genealogist takes one at a time.

The record-hint tests are 6 easy, 68 medium and 40 hard. Only 8 are in the United States, and in 40 the hinted record is a different person, so the right answer is "no". The strip tests cover the ground this pool does not, and they run on the lite runner (see "Adding things back").

### Hidden tests

Fifteen of the strip tests are set aside as hidden tests. No one debugs against them, and no PR check runs them (see the developers section). They are not chosen yet: choose them, and list them here, before the first nightly run.

### Issue template

The issue body must not give away the answer. The README's reviewer notes and expected-findings.json contain the answer, so keep both out of the body. Put the answer key in a collapsed section at the end, marked to open only after both runs.

```markdown
## Comparison test: <test id>

**Run order:** Browser arm first
**Model:** Opus 5.5
**FamilySearch person:** <PID>

How to run it: docs/comparison-testing-guide.md, "Running a test".

### Research question
<researcher_question from fixture.json, verbatim>

### Opening prompt (paste into both arms)
Research question: <question> The person is FamilySearch person <PID>.
Research this question and write your conclusion to conclusion.md in this folder,
with the evidence for it and a full citation for each source.
Do not change anything in Family Tree.

Add for the browser arm: Use the browser for all research.
Add for the MCP arm: Use the Genealogy Research tools for FamilySearch and the browser
only for other websites.

### Results (fill in after both runs)
| | Browser arm | MCP arm |
| --- | --- | --- |
| Findings met (of N) | | |
| Wrong conclusions | | |
| Citation quality (1-3) | | |
| Minutes from start to finish | | |
| Usage used (the figure at the end less the figure at the start) | | |
| Times I had to step in, and why | | |
| Stopped before Claude finished (why) | | |
| FamilySearch.org pages opened in Chrome | not counted | |

### FamilySearch.org in the MCP arm
| Page | What Claude wanted there |
| --- | --- |

### Failures
| Arm | What happened | Kind | PR |
| --- | --- | --- | --- |

### If the MCP arm failed
Steps to the answer (from the browser run, or found by hand):

What the MCP run did at that point:

What the replay showed:

What I changed, and how the rerun went:

What made the MCP arm pass (the PR):

### Files
Browser arm (attach its conclusion.md and closing.md):

MCP arm (attach its conclusion.md and closing.md):

Put one outcome label on the issue.

<details><summary>Answer key: open only after both runs</summary>
<expected findings, in plain words>
</details>
```

## Scoring and reporting failures

An arm passes when its conclusion states every finding the answer key counts and none of the key's wrong conclusions. The two arms give four outcomes, and each has its own next step. The tester's steps for each are in the guide, "Act on the outcome".

| Browser arm | MCP arm | Label | What the tester does |
| --- | --- | --- | --- |
| Pass | Pass | `outcome:both-pass` | Records the results, fixes or reports each tool problem, and closes the issue. |
| Fail | Pass | `outcome:mcp-only` | Records why the browser arm failed: those rows are the evidence that the server does better than the website. Fixes or reports each tool problem. |
| Pass | Fail | `outcome:browser-only` | Finds the step where the MCP run fell behind the browser run, and fixes it. |
| Fail | Fail | `outcome:neither` | Finds the record by hand, then works out whether the tools or the method fell short, and gets the MCP arm to pass. |

For a failed MCP arm the tester replays the run with the answer known: Claude is given the record and asked to reach it with the server's tools alone. A replay that cannot reach the record is a tool failure. A replay that reaches it easily is a method failure.

Sort every MCP-arm failure into one of eight kinds; each kind points to a different fix.

| Kind | What it looks like | Fix |
| --- | --- | --- |
| Missing tool | The browser arm used a FamilySearch feature the MCP arm had no tool for, or the MCP arm went to the website for it | Add a tool |
| Tool error | A tool failed or timed out | Fix the tool |
| Thin tool result | The MCP tool exists but left out something the model needed | Improve that tool's output |
| Misleading tool | The model picked the wrong tool, misused one, or went to the website for something a tool does | Fix the tool description or arguments |
| Method mistake | The model had good data and handled it badly: it skipped a search a genealogist would run, accepted a same-name match, or left a conflict unresolved. Usually in both arms | A skill. The tester adds or improves one on a branch, builds the plugin, and reruns the MCP arm with it |
| Missing knowledge | The model did not know a fact about the place, the period or its records | Reference material behind a lookup tool, or inside a skill |
| Lost track | Late in a long run the model forgot or contradicted something it found earlier | A skill that has Claude keep notes in a file as it works. |
| Browser-only | Something only a browser can do, such as a site with no FamilySearch equivalent | Nothing for the server to fix |

A failed browser arm gets one of five kinds: Blocked, Too slow, Could not read a page, Did not find the record, Wrong conclusion.

Every run uses the tester's own build, so no run waits on a deploy. First runs are built from `main` (`make mcpb` and `make plugin`), updated at the start of each testing day. A fix is tried by building the branch instead: a tool change is the branch's desktop extension, and a skill is the branch's plugin. The tester goes back to `main` afterwards, or their next test runs on the branch.

A visit to FamilySearch.org in the MCP arm is not a failure by itself. It goes in its own table in the issue. The tester sorts each visit into Missing tool, Thin tool result or Misleading tool.

What goes where:

- **The issue** is the work queue, built by `eval/harness/scripts/build_comparison_issues.py`: the instructions, the answer key, who has the test, and the tester's results and notes while they work. The tester writes nowhere else. Record the results even when both arms pass.
- **Labels:** every issue carries `comparison-test`, and the tester adds one outcome label.
- **A run folder in the repository** is the record: `eval/runlogs/comparison/<test>/<date>/` holds pass or fail for each arm, the findings met, the minutes and the usage used, the failure kinds, the FamilySearch.org visits, the diagnosis, and each arm's conclusion.md and closing.md. `make comparison-import` copies each closed issue into its folder, and one PR commits a batch of them. It refuses an issue with no outcome label, an empty results cell or a missing file, and says which.
- **A PR description** says why a change was made: the failure kind, the run folders that showed it, and the result before and after. It becomes the commit message, so `git log` on a tool or a skill gives when and why it changed.
- **Browser arm only:** note in the Failures table any FamilySearch page or feature Claude used in the browser that the MCP arm can't reach (for example a catalog page, the Research Wiki, full-text search or an image viewer).

The outcome labels give the four counts with one `gh issue list` each while the round is running. The overall comparison is computed from the run folders.

### Reading the results

- **By test, not by total.** Each test lands in one of four boxes: both arms met its findings, only the MCP arm did, only the browser arm did, or neither did. "Only the browser arm" is the work list for the server. "Neither" is where skill candidates come from.
- **The MCP arm is reported twice:** over all its runs, and over the runs where Claude never opened FamilySearch.org. The second number answers whether an agent can use the server in place of the website.
- **By server build and skills.** Fixes merge during the round and each tester builds `main`, so each MCP run records the server's build and the skills Claude loaded. The roll-up reports three things separately: the browser arm, the MCP arm with the tools alone, and the MCP arm with skills. A fix is shown to help by the rerun on the build or plugin that carries it.
- **The hosted connector is checked separately.** The round runs on desktop extensions built from `main`, so it does not exercise the connector's sign-in or its hosting. Before the results are used to speak for the connector, a sample of the tests is rerun on it.
- **First runs are the comparison.** The outcome label records the first run of each arm. A rerun after a fix shows that the fix works, and is reported with the fix.
- **One run is one sample.** A test can come out differently on a second run, so one disagreement shows where to look, and the comparison is read over all the tests.
- **The coverage checklist** is every FamilySearch feature Claude used in the browser, in either arm, set against the lite server's tools. Each feature is then covered, missing, or deliberately left out. That list is the direct answer to the coverage goal.

## Adding things back

The manual round names candidates. It does not decide them. What comes back is decided on the lite runner (`make e2e-lite-run`, [`../specs/e2e-test-spec.md`](../specs/e2e-test-spec.md) "Lite runs"), which runs one test against its frozen starting tree, strip tests included, with one judge grading every run.

- **Skills ship in a skills-only plugin** (`packages/engine/plugin`, built with `make plugin`): no agents, no hooks and no connector inside it. Claude Desktop does not load skills from a connector, so a plugin is how a skill reaches a tester today. When Claude Desktop does, the same skills move into the server and the plugin goes away.
- **Few skills, one per research step.** Claude picks a skill from its one-line description, and skills that overlap get picked badly. The guide names the skill for each step, and a fix goes into that skill. The plugin starts with no skills: a skill file exists once a failing test has earned it.
- **A tool before a skill.** A rule that code can check goes into the tool. A skill holds the order of work and the method.
- **One change at a time:** one skill, one tool, or one tool description.
- **With and without.** Run the same tests with the change and without it, each test at least twice. A run on the lite runner is compared only with another run on the lite runner, never with a manual run.
- **Read which tests flipped,** in both directions, not the total. A change that fixes three tests and breaks one that was passing has broken something.
- **Keep it only if it holds up.** The same goes for a tool the server already has: `DENY=<tool>` runs a test without it.
- **Check that the skill loaded.** A pass in a run where the skill never loaded says nothing about the skill.
- **A skill keeps its cases.** The test that showed the need for a skill becomes that skill's first case under `eval/tests/skills/<skill>/`, and every change to the skill runs its cases with the skills and without them: `make skill-cases SKILL=<skill>` ([`../specs/e2e-test-spec.md`](../specs/e2e-test-spec.md), "Skill cases").
- **A restored skill brings its tests.** The old agent's judgment tests come back with the skill and ship beside it (see "Reusing the agent-specific tests").
- **No agents come back.** What an old agent did comes back as a skill or a tool.
- **Watch the tool count.** The server has 44 tools, and a model chooses worse as the list grows past 30 to 50. A new tool covers something a researcher wants to do, not one FamilySearch API.

The lite runner loads the plugin's skills by default, and `SKILLS=0` runs the same test without them, as `DENY=<tool>` does for a tool. Its run log records the skills the session offered and the ones Claude loaded.

## Developers: PRs and overfitting

Every PR has to help questions beyond the test that exposed the failure. The full suite can't run on every PR. These checks cost much less.

### Every PR

- [ ] Links its issue and names the failure kind.
- [ ] Adds a fast unit test that pins the tool's new behavior.
- [ ] Contains no test-specific strings. A CI check fails any PR that adds a test's surname, place name, PID or collection ID to tool code or descriptions.
- [ ] Runs the 2 or 3 e2e tests that call the changed tool, plus 1 picked at random, on the lite runner. The first full run of the suite gives the map from tool to tests; build it once and reuse it.
- [ ] A change to a skill runs that skill's cases instead, and carries the table they print.
- [ ] The author reruns the MCP arm on a question outside the suite, such as one of their own ancestors, and notes the result in the PR.

### Reviewers

- Ask of every change: would this help an unrelated question?
- Look hardest at changes to tool descriptions. Prefer fixes that add data or a missing capability over wording that steers the model toward one answer.
- A method mistake, missing knowledge or a lost-track failure is not fixed by wording in a tool. It is fixed in a skill.
- A new tool and a restored skill are Dallan and Richard's decision. The author runs the comparison on the lite runner and sends them the result.

### Catching what PRs miss

- **Nightly:** run the full suite on main on the lite runner, in parallel. Revert any PR that caused a regression.
- **Weekly:** run the hidden tests. If the visible tests improve and the hidden ones don't, the fixes are overfitting.

## Reusing the agent-specific tests

The agent-specific tests, their harness and their 247 shared scenarios were deleted from main; they are at the `old-server` tag (`docs/old-server.md`). Most of them can come back as the fast regression set that e2e tests are too slow to be. Each one is a project-state scenario (research.json, tree, judge brief) plus a user message, MCP fixtures and a rubric. The agent around it goes away; the genealogy problem stays.

Sort each test into one of three groups:

| Group | What it tested | What to do |
| --- | --- | --- |
| Routing and workflow | Which skill or agent ran, hand-offs, hooks, who may write a section | Retire. Nothing left to test. |
| Tool behavior | What an MCP tool returned or how it staged results | Rewrite as deterministic tool tests that call the lite server directly, with no model. They run in seconds. |
| Genealogical judgment | Resolving a conflict, a timeline, checking warnings, citations, deciding two people are the same | Keep. Run the same scenario and message against the main model with the lite server, judged by the same rubric minus its routing dimensions. |

The judgment group does two jobs:

- **A fast check for PRs.** A judgment test runs in minutes, so a PR can run every judgment test that touches the changed tool.
- **The tests a restored skill ships with.** A judgment test that passed with its old agent and fails with the lite stack names the skill worth restoring, and then stays with that skill as its own check.

Three things need work first. A test is restored from the `old-server` tag with a runner of its own, since the unit harness is gone. The MCP fixtures recorded the old tools' shapes, so recapture or map them for the lite server. And the user messages often address a skill by name, so reword them as plain requests.

## Still to check

- [ ] Before the first skill merges: check on a screen that typing `/` in the message box lists a plugin's skills, that a removed plugin's skills leave that list, and whether a disabled plugin's skills leave it too.

## Later

- **Automate the browser arm.** Once the manual round shows the setup works, Claude Code with `--chrome` can run the browser arm in the headless harness. Compare those runs only with Claude Code plus the MCP server, not with the manual runs.
