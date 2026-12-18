# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

It holds the rules a correct change follows anywhere in the repo. Two more files hold one
directory's detail: [packages/engine/CLAUDE.md](./packages/engine/CLAUDE.md) (adding a tool,
external services, auth, config fields, shared modules) and [eval/CLAUDE.md](./eval/CLAUDE.md)
(lite runs, skill cases, grading). Each loads when you open a file in its directory with the
Read tool; shell commands often do not load it. So read the one that applies before you plan,
make or review a change there.
[DEVELOPMENT.md](./DEVELOPMENT.md) holds the build, test and deploy recipes.
[docs/architecture.md](./docs/architecture.md) is the map: what the pieces are, where a
change lands, and what nothing checks. On conflict, the CLAUDE.md files win.

## What this project is

**The MCP-lite server.** One TypeScript MCP server of 44 genealogy tools, used on its own
in Claude: the model holds the tools, and there are no agents, no hooks, no project and no
project files (`docs/specs/e2e-test-spec.md` §17). The server holds no research logic. A
tool reads FamilySearch, the FamilySearch wiki or another service, and answers; the
research method is the model's and the skills'. The one research state is the
researcher's own `AI Research` tree, a FamilySearch user tree in their account, which the
six `user_tree_*` tools read and write (`docs/specs/user-tree-tools-spec.md`); no tool
writes to Family Tree. It handles research tasks and verify tasks.

It ships two ways from one `src/`:

- **The `.mcpb` desktop extension**, over stdio, installed in Claude Desktop
  (`make mcpb`).
- **The `Genealogy Research` connector** on `malachi`, over Streamable HTTP. It moves to
  FamilySearch hardware before a public alpha.

**Skills may go with it.** `packages/engine/plugin/` is a skills-only plugin
(`make plugin`). A new capability is a skill, never an agent, added only by the steps in
`docs/comparison-testing-guide.md`, "Adding or improving a skill". Each skill has regression
cases in `eval/tests/skills/<skill>/`, and any change to a skill runs them:
`make skill-cases SKILL=<skill>` ("Skills" below).

**The old research stack is at the `old-server` tag.** The project tools, the writer
tools, the plugin's agents and hooks, the hosted web alpha, the prototype worker and the
unit eval harness were removed from main. Do not build, file or recommend work for them.
To bring something back, read it at the tag and copy it into a tool or a skill:

```bash
git fetch --force origin tag old-server
git show old-server:packages/engine/mcp-server/src/tools/research-append.ts
```

`docs/old-server.md` says what each old capability was, where its code is, and which
committed e2e runs used it.

## Testing and deploying the beta

The beta runs on one server, `malachi`, behind the `Genealogy Research` connector, with
no test server. Everyone tests their own branch, in their own Claude account, before it
reaches anyone else. Only the lead deploys: back up before every deploy, undo a bad one by
redeploying the previous commit, and deploy nothing during the demo or its rehearsals.
Recipes: [DEVELOPMENT.md](./DEVELOPMENT.md), "Testing a change before it reaches anyone".

## Architecture you must understand before changing anything

Code that needs the network runs on the host, as an MCP tool. Code that ships in a skill
runs wherever Claude runs the skill, which may be a sandbox with no reliable network
egress (ADR-0001). So a skill is instructions, plus at most stdlib-only Python that calls
nothing. When adding a feature, ask: "Does this need the network?" If yes, it is an MCP
tool. If no, it can be skill prose.

The default `wiki-query-api` and Pop Stats host is a developer's personal machine, and it is
**publicly reachable** through Tailscale Funnel. Never describe it as private, undeployed or
unreachable, in a README, a known-limits list or a review.

## Where things go

- `docs/specs/` — finalized specs, the source of truth an implementation is checked
  against: read the two side by side and quote both. A live tool has a live spec. A spec
  states the fact, never a ticket number.
- `docs/plan/` — implementation plans for work that is **not yet built**, and nothing
  else. An architecture note, a status log, a measurement or a spec is not a plan. Update
  a plan's `**Status:**` line when the work lands, and delete the plan once it ships; fold
  any rationale worth keeping into the spec.
- `docs/testing-guides/` — the two setup paths no automated check reaches. Do not add a
  per-tool testing guide: a tool is verified by its tests, its `dev/try-*.ts` script and
  the transport smokes.
- `docs/catalog.md` — the user-facing catalog of tools and skills.
- `small-and-simple/` — functions for FamilySearch to run inside its own Node server.
  Independent of everything else: it imports nothing from `packages/` and re-implements
  engine pieces on purpose, so "Code reuse" below does not apply across that line. Its
  README owns the contract each solution follows.

## Work you find along the way

The project winds down at the end of 2026, and every issue filed now costs someone to vet
it, someone to implement it and two to review it. **Finish what your task turns up in the
PR you are working on.** Stop at the first of these that fits:

1. **Fix it in this PR.** The default. You have the context loaded; whoever picks up a
   ticket has to rebuild it from nothing. This always covers what your change broke, left
   half-done or made stale, and the rest of your own issue.
2. **Comment on the issue that already covers it.** One search, then stop:
   `gh issue list --state open --search "<path or symbol>"`, plus a grep of the
   `**Touches:**` lines.
3. **Drop it.** An improvement, a nit, a test you would like, an open question, anything
   that would cost a second round of comparison runs — whatever does not meet step 4.
   Don't list it in the PR body.
4. **File a new issue** only for a bug that harms researchers' data, or a missing guard (a
   way CI can be green while the thing is broken), that you cannot fix here: it needs a
   different skill (a code fix found during fixture work, or the reverse), or it is too big
   **and you have opened the call sites and counted**. Name which, with the files and
   roughly the lines, in both the PR body and the issue body.

**A failing test is never a new issue.** Don't delete, skip or `xfail` a test to land and
then file one to restore it. Make it pass in this PR; if its fix belongs to another open
issue, put the restore in that issue's done-when.

**While working a PR, Claude does not propose new issues.** No "follow-ups", "out of
scope" or "suggested issues" lists, and no "should I file an issue for this?". Fix it,
comment on the existing issue, or drop it. Offer to file only what meets step 4, and say
which part of step 4 it meets.

A follow-on PR, a Task, and a "known limitation" written into a docstring or a PR body
are all step 4 in disguise: the same debt, minus the tracking. If you can describe the
limitation precisely enough to document it, you understand it well enough to fix it.

**Creating the issue is the whole job: do not call the Projects API yourself** (no
`gh project` commands, no `addProjectV2ItemById`). A workflow files the card into Backlog
the moment the issue opens. A `gh` token without the `project` scope, the default after
`gh auth login`, fails a board write *while still creating the issue*, which looks like
success.

**Do not reintroduce a queue file under any name.** This replaced `docs/TODOs.md`, retired
2026-08-02.

**Never write "does not close #N" in a PR body.** GitHub's closing-keyword parser matches
the substring `close #N` and has no notion of negation, so a sentence disclaiming an issue
closes it on merge. To say an issue is *not* addressed, write "issue #N stays open".

Label `developer` or `genealogist` by who does the work, and add `nothing-checks` when the
item **is a missing guard**. That label is the register `docs/architecture.md` keeps under
"What nothing checks", so an unlabelled gap is invisible to every reader who looks there.

The `gh issue create` line, the `**Touches:**` line, the `icebox` label, what belongs in a
body, and the hook that gates filing are in [DEVELOPMENT.md](./DEVELOPMENT.md), "Follow-on
work you find along the way". The order above is the rule; that section owns only the
mechanics.

## Skills

A skill is `packages/engine/plugin/skills/<name>/SKILL.md`: frontmatter with `name` (the
folder's name) and `description`, then the instructions. The `description` decides when
Claude loads the skill, so say there when it applies. It stays under 1024 characters with
no `<` or `>`; `check_skill_frontmatter.py` fails the build otherwise, and over the cap
the skill fails to load silently.

- **A new capability is a skill, never an agent** (lead, 2026-12-09). What an old agent
  did comes back as a skill or a tool, by `docs/comparison-testing-guide.md`, "Adding or
  improving a skill". A tool change comes first; a skill is for method no tool can supply.
- **Write it for any family.** It names no person, place, date, ID or collection from a
  test, and never states an answer.
- **No explanatory prose in a `SKILL.md`.** Every line is a billed prompt token on every
  load. No comments, no rationale, no note of what was tried before. Write the
  instruction; the reasoning goes in the PR or the issue.
- **Any change to a skill runs that skill's cases.** A case is one research question
  with checks on what the run did: `eval/tests/skills/<skill>/<case>/`, outside the
  plugin, which ships skills only. `make skill-cases SKILL=<skill>` (Windows:
  `eval\RunSkillCases.bat`) runs each case three times with the plugin's skills and three
  times without them, on live FamilySearch, billed, and prints a table. Put the table in
  the PR body and commit none of the run's files. Every case must end in `PASS`: `FAIL`
  means the skill did not load or a check failed, and `NO LIFT` means the runs without
  the skills passed too, so the case does not measure the skill. A new skill ships with
  at least one case, made from the test that showed the need for it
  (`tests/packaging/skills-plugin.test.ts` fails a skill with none). A changed
  `description` runs every skill's cases. How to write a case:
  `docs/comparison-testing-guide.md`, "Adding or improving a skill". The contract:
  `docs/specs/e2e-test-spec.md` §18.
- **A skill change is also verified by the comparison runs** in
  `docs/comparison-testing-guide.md`, and by lite runs with and without the skill
  (`make e2e-lite-run TEST=<slug>` and `SKILLS=0`, per `eval/CLAUDE.md`).
- **Backticks in a skill are for the server's own names**: a tool, a parameter or a
  value, spelled as the server spells it. `tests/packaging/skill-names.test.ts` fails on
  any other backticked word, which is how a renamed tool or parameter is caught.
- **Prose is the last resort.** Before writing a rule into a skill, ask whether a tool can
  enforce it: a tool contract binds everywhere and cannot be argued with; a rule the model
  reads is not a rule the model follows.

## Important conventions

### Identifier casing

**A tool parameter is camelCase** (`birthPlace`, `personId`, `collectionId`), and so are
`config.json` keys and the upstream full GedcomX FamilySearch returns. The simplified
GedcomX a tool returns is snake_case (`standard_date`, `couple_relationship`);
`src/utils/gedcomx-convert.ts` does that rename once, in tested code behind
`docs/specs/simplified-gedcomx-spec.md`. A camelCase field on a flat tool response with no
snake_case neighbours is correct and stays (`imageRef` on `image_read`). The thing to
avoid is mixing both conventions within one object.

### A new lint must be proven to fail

Before committing a lint, validator or CI check, break the repo so the check fires and
watch it fail. A check that cannot fail reads as coverage and is worse than none. Three
ways one silently passes here: a grep whose pattern excludes its own tree, a `git grep`
that skips untracked files, and a field-name match that collides with an unrelated key.

**One break is not a proof.** Those three are about the check's reach. The other way
through is the shape of the input at the site: unquoted, commented out, wrapped in another
call, a stringified argument, a `null`, an empty list, a missing token, a value that
parses to `NaN`. Break it two or three ways. An argument parsing to `NaN` and a typo'd
`--only` matching nothing each made a tool exit 0 having done nothing, past a guard added
beside it.

**Prove the other direction too.** A guard fails two ways: wrongly blocking legitimate
work, and wrongly passing the bad thing. Breaking the repo tests only the second. Show a
legitimate variant the check still accepts (a reflowed line, a renamed local, a valid
alternate spelling), or it will be skipped within a month.

When the bug is the second instance of a class already fixed, write one shared guard, not
a second one-off. Prove the guard **emits** on a planted defect, not only that it exits
non-zero: a log-line-only guard and a broken guard both produce the same empty output
(lead, 2026-09-25).

### A ruling binds only while its premises hold

A ruling (a `**Ruling:**` comment, a `Decided (lead, …)` line, "lead ruling <date>" in a
doc) is a call made on the facts shown at the time. It is not a rule. When a fact it
rested on turns out wrong, or new information bears on it, it stops binding: say what
changed, then decide on the current facts (if the call is yours) or put it back to whoever
ruled. Never enforce a ruling against the evidence, and never cite one as the reason
something cannot change. Credit a ruling to the person who answered; `(lead, …)` means
Dallan answered it himself.

### A measurement that disagrees with belief is re-measured, not reworded

When a recorded measurement contradicts what you believe, re-probe until the two agree.
Do not reword prose until the guard goes green, and do not add a provenance escape hatch
so the belief can sit beside a verdict that denies it. A verdict stuck at `OPEN` or
`NOT MEASURED` is a measurement-design task, not a re-run. `measured-figures.test.ts`
matches wording, not meaning; its failure message says the same.

### Python file I/O: always pass `encoding="utf-8"`

Every Python `read_text()`, `write_text()` and `open()` on a text file, and every
`subprocess` call in text mode, passes `encoding="utf-8"` as a keyword, in eval scripts, CI
checks, skill scripts, `apps/server/` and tests alike. A bare call crashes on the
genealogists' Windows machines. `eval/harness/tests/unit/test_encoding_lint.py` enforces it.
For a vendored third-party script, apply the patch and record it under a "Local
divergences from upstream" note.

## Code reuse

Before writing new logic, check whether it exists. If it does, call it. If it is close,
extend it (add a parameter, widen the return type) rather than copy it. If you find
yourself pasting code from one tool into another, lift the shared piece into a module.

Where the engine's shared code is, under `packages/engine/mcp-server/src/` (what each one
exports is in `packages/engine/CLAUDE.md`, "Shared modules"):

- `auth/` — tokens, config and PKCE.
- `utils/http.ts` — every external call; `utils/fs-fetch.ts` — every authenticated
  FamilySearch call. Both send no user agent of their own: pass `BROWSER_USER_AGENT` from
  `constants.ts`, since FamilySearch 403s any other.
- `utils/place-resolver.ts` and `utils/place-api.ts` — places.
- `utils/gedcomx-convert.ts` — full GedcomX to simplified and back.
- `utils/search-helpers.ts` — validators, output shaping and error parsing for search tools.
- `types/` — response shapes two tools share.

Don't pre-extract for hypothetical reuse. Two near-duplicates is the signal to
consolidate; one is not.

## Reviewing a PR

Use `/review` (`.claude/skills/review/`). It ships with the repo, so cloning is the whole
install. Do not reach for a `/review` from any other toolchain: teammates do not have it,
and it reads neither this repo's suites nor the human reviews on the PR.

## What NOT to do

- Don't put network-calling code in a skill. Network code is an MCP tool.
- Don't add non-stdlib Python to anything that ships in a skill.
- Don't create one MCP tool per provider or endpoint. Use generic tools with parameters.
- Don't add an agent or a hook to the plugin. A new capability is a skill.
- Don't give a tool a project, a project path or a write to the user's disk. The server
  keeps no research state but the researcher's `AI Research` tree on FamilySearch, which
  only the `user_tree_*` tools write.
- Don't build on, file work for, or recommend work for the old stack. It is at the
  `old-server` tag.
- Don't read a FamilySearch token or per-user config except through
  `packages/engine/mcp-server/src/auth/`, passing the caller's `Principal`. A module-level
  or async-local default is cross-user impersonation.
- Don't add an env-var fallback for per-user config or for the FamilySearch client ID, whose
  sole source is the bundled `packages/engine/mcp-server/config/familysearch.json`.
