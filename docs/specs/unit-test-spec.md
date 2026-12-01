# Unit Test Format Specification

**Project:** Cowork Genealogy — an AI genealogy research assistant
**Scope:** Skill-level evaluation tests written by genealogists, graded by LLM judge + human verification

---

## 1. Overview

Each unit test exercises a single skill in isolation: given a project state and a user message, does the skill produce correct output? Unit tests are the primary vehicle for iterative skill improvement (Phases 1-3 in the testing plan). They are cheaper and faster than e2e tests.

There are two kinds of tests per skill:

- **Genealogist tests** (JSON files) — scenario-based tests created by junior genealogists via the [eval CRUD UI](eval-crud-ui-spec.md). Graded by an LLM judge using a two-tier rubric (base + skill dimensions), then verified by humans.
- **Developer tests** (Python files) — deterministic structural validators written by developers. Run against the output of every genealogist test to catch schema violations, broken references, and ownership table breaches.

Unit tests serve two purposes:

1. **Skill quality** — Does the skill prompt guide Claude to produce correct genealogical output?
2. **Skill triggering** — Does the skill activate when it should and stay silent when it shouldn't?

Target volume: **10-20 tests per skill**, split roughly 50/50 between positive (should-trigger) and negative (should-not-trigger) cases. Negative tests emphasize near-misses — scenarios that look similar to the skill's trigger but should activate a different skill instead. See Section 12 for the volume rationale and how this relates to the description optimizer's needs.

### Scope and limitations (v1)

The format and harness in this spec target **single-turn skill evaluation**. The user sends one message; the skill produces output; the test ends.

**Multi-turn skills — covered via decomposition.** Two skills have multi-turn workflows in production. Both are testable in v1, but with reduced coverage:

- **`init-project`** (an agent) — production workflow asks the user for the research objective. For testing, put the full objective into `input.delegation`: *"Create a project to identify parents of Patrick Flynn, born ~1845 PA, died 1908 Schuylkill Co."* The agent should write a valid `research.json` and `tree.gedcomx.json` without needing follow-ups. v1 tests cover *structural output* but not whether the agent asks for the objective when the message is vague; that coverage is deferred.
- **`search-external-sites`** — production workflow is "generate URL → user pastes capture → analyze capture." Decompose into two single-turn tests:
  - *URL generation test* — positive test under `search-external-sites`. The skill generates a search URL; grade on URL correctness, log entry shape.
  - *Capture analysis test* — positive test under `record-structurer` (the receiving agent) with the pasted capture content embedded in the input. Grade as a normal extraction.
  - v1 covers both phases; what's lost is the *handoff* (does the skill correctly wait, or recover if the user pastes the wrong file?).

True multi-turn dialogue support (canned user replies, scripted turn arrays) is a future spec revision.

**Out of v1 scope:**

- **MCP-endpoint-only tests.** The master testing plan calls for unit tests on MCP endpoints with three axes (tool selection, argument quality, response interpretation). All three surface through a skill that calls the tool, and the MCP server has its own Vitest suite (`packages/engine/mcp-server/tests/`) for protocol/argument correctness. Tool usage is graded as a rubric dimension on the calling skill (Section 7), not as a standalone test.
- **Multi-turn dialogue support.** See above.
- **Skill chains.** A single test exercises one skill in isolation. Tests that span multiple skills (e.g., `research-plan` → `search-records` → `extraction_append`) belong in the e2e framework (`docs/specs/e2e-test-spec.md`).
- **Schema versioning.** Schema breakage is acceptable during build-out (per `research-schema-spec.md` §7). No migration story in v1.
- **Skill-body length, in either direction.** A test grades a **single invocation in fresh context**, so this harness cannot see multi-hour retention — and that is where a large SKILL.md earns or wastes its tokens. A skill body enters context once, via the `Skill` tool, and nothing reloads it; successive auto-compactions evict it. Measured over one real 309-turn session, `search-records` (then 41.6 KB) was resident for **228 of 309 turns** and invoked exactly once, after which its *unanchored* rules decayed: `count: 50` held at 100% while the body was resident and fell to 45%, and "always call `rank_search_matches`" fell from 77% to 3%, leaving 114 searches hand-triaged. Every rule with a **structural anchor** — the tool rejects the violation, its output feeds a step that cannot proceed without it, or it leaves a durable trace the agent re-reads — held at 100%. Consequence for this harness: it will bless a cut that removes something only a long session needs, and equally bless an addition that earns nothing. **The variable is anchoring, not length** — so the remedy is to anchor the rule, not to shorten the body, and both rules above are now `record_search` contracts (`defaultCount` and the always-rank step). See `docs/adrs/ADR-0003-anchor-cross-turn-rules-structurally.md`. **Skill-body length is not gated in either direction**, and a length *correctness* gate was declined in 2026-08 for two reasons. First, any cap is satisfiable by moving prose into `references/`, which the size lint does not track — it matches `skills/*/SKILL.md` and `agents/*.md` only, and `search-records` already carries more bytes in `references/` than in the body being measured, so `git mv` clears any threshold while removing nothing from an invocation. Second, the thresholds that bind are the wrong ones: two of the four largest bodies are agents, which this bullet exempts, so a cap low enough to bind `person-evidence` (40,070 B) condemns both of them, while the only band that binds `search-records` (54,917 B) alone and spares `record-extractor` (53,845 B) is a ~1 KB window around a single file. Ask "what anchors this?" at review instead. Size *visibility* — warn-only, no ceiling — is the standing prompt-budget check. Shrinking for **cost** was declined in the same pass and for a separate reason: the benefit is unmeasured (the one trim that was measured never had its e2e effect confirmed) while the one controlled split made things worse. ADR-0003 carries that decision and its reopen trigger. Plugin **agents** are exempt from the decay argument entirely: they run in fresh context per invocation and cannot decay this way.

### Division of labor

| Who | Writes | Graded by |
|-----|--------|-----------|
| Junior genealogists + developers (one combined role) | JSON test files, scenarios, MCP fixtures, per-test `judge_context`, the **skill rubric** (`eval/tests/unit/<skill>/rubric.md`), and the Python pytest validators | LLM judge + human verification; pytest for the validators |
| Senior genealogists | Golden sets; PR review and merge | Used as calibration baseline |
| Project maintainer | Base rubric (shared by every skill), global judge prompt | — |

### What the test file contains

- Which skill is being tested
- The user message that triggers (or shouldn't trigger) the skill
- A reference to a project state scenario (created or selected by the genealogist)
- References to MCP tool response fixtures (created or selected by the genealogist)
- Plain-English `judge_context` notes the LLM judge reads as background to ground its rationales (not scored as a separate dimension)

### What the test file does not contain

- Full inline project state (referenced by scenario name instead)
- Deterministic checks (those live in developer Python tests)
- Run results or grading output (those live in `eval/runlogs/`)
- MCP fixture data inline (referenced by file name)
- Lifecycle metadata (status, created_by, reviewed_by — tracked by the CRUD app, not the test file)

---

## 2. File Location and Naming

```
eval/tests/unit/<skill-name>/
  rubric.md                                    # skill-specific grading dimensions
  birthplace-ireland-vs-pennsylvania.json      # genealogist test (positive)
  concordant-sources-no-conflict.json          # genealogist test (positive)
  search-request-not-extraction.json           # genealogist test (negative)
```

Genealogist test files are named with a short kebab-case slug describing the scenario. The directory contains only files genealogists authored or need to see — no Python code.

Developer validators live separately:

```
eval/harness/validators/
  test_conflict_resolution.py
  test_extraction_append.py
  test_search_records.py
  ...
  extraction_validators.py
```

One file per skill, following pytest naming conventions. A module without the
`test_` prefix is shared code the runner never loads on its own:
`extraction_validators.py` holds the checks the extraction-append and
record-structurer suites both import.

---

## 3. Fixtures

### 3.1 Scenarios

Scenario fixtures provide the starting project state for a test. Each scenario is a directory containing:

```
eval/fixtures/scenarios/<scenario-name>/
  research.json        # Starting research.json state
  tree.gedcomx.json    # Starting tree.gedcomx.json state
  README.md            # Human-readable description for the UI dropdown
  judge-brief.md       # What the judge reads about this scenario (required for a new scenario)
```

Both JSON files must conform to their respective schemas (`docs/specs/research-schema-spec.md` and `docs/specs/simplified-gedcomx-spec.md`).

**`judge-brief.md` is the judge's copy; `README.md` is the author's.** The judge's
`{scenario_readme}` slot reads `judge-brief.md` whole when it exists, and the README
only when it does not (`harness/scenario_brief.py::load_scenario_brief`, shared by
the live run and `make judge-regrade`). A brief carries only what the fixture JSON
cannot say, because `{before_state}` already renders the project state from the
JSON: whether the data is synthetic or real, that FamilySearch and wiki answers
come from test fixtures while the tools that read or write the project's own
files run for real against a copy of it, and which parts of the state are
intentional rather than defects. It never states what a correct
run does, and every concrete claim in it is checked against the fixture files: a
false statement of content leaks as badly as a verdict. Provenance, authoring
notes and "what it exercises" stay in the README, which reaches no grader once a
brief exists. An empty brief is a deliberate "tell the judge nothing" and renders
`(scenario brief intentionally empty)`, distinct from `(stateless test)`. A
scenario with neither file still stages its state, so it renders
`(scenario has no judge brief or README)`, never `(stateless test)`.

The README fallback exists until every referenced scenario has a brief. It is
reported, never silent: each fallback run carries a `scenario_readme_fallback`
entry in `output.warnings` (a harness advisory, not a judge rule), or
`scenario_brief_missing` when the scenario has neither file, the end of every
suite prints `N test(s) graded without a judge brief, on a README or nothing`,
and a regrade prints the same count. Removing the fallback is the last step of
the brief sweep.

A new scenario needs a `judge-brief.md`. Every scenario a unit test references
has one unless it is named in `eval/harness/tests/unit/scenarios_without_brief.txt`,
the scenarios that had none when the sweep began. The list only shrinks:
`test_scenario_brief.py` holds it to `WITHOUT_BRIEF_CAP` names, which each wave of
briefs lowers, and fails a listed scenario that has a brief, a list out of byte order,
a repeated name, and a name that no longer exists or no test reads. Every fixture id
a brief names in code, inline or fenced (`a_017`, `p_2`, `I12`, `N3`, …), must exist
somewhere in that scenario's JSON; an id is a letter prefix the fixtures use,
followed by digits. A PR that edits a scenario's JSON re-checks the claims in its
`judge-brief.md` in the same PR. A scenario name must match its directory exactly; a mis-cased
name raises `InvalidScenarioError` rather than rendering `(stateless test)`.

An `oversize_tool_result` entry in `output.warnings` (a harness advisory) means
an MCP tool's answer was over Claude Code's token cap and reached the agent named
in the entry only as a "too large, saved to file" notice. Its `can_read` says
whether that agent holds `Read` (from its agent file's `tools:`; the main thread
always does): `false` means the agent never saw that tool's answer, `true` means it
could have opened the saved file. It is read from the run's transcripts, not the
fixture's size, and is not shown to the judge.

An `unparsed_tool_input` entry in `output.warnings` (a harness advisory) means the
agent wrote a tool call whose input was not valid JSON, so Claude Code refused it
before the tool saw it and the agent wrote the call again. `count` is how many such
calls the run made and `bytes` the size of each. They are left out of the
`uncovered_tool_call` tally, since no fixture can cover one, and the end of every
suite prints `N tool call(s) in M test(s) were refused as invalid JSON before
reaching the tool, and written again`, naming the tests. A test can pass with any
number of them, so read that line when a suite's agent changes model or effort.

**How scenarios reach Claude:** The harness creates a temp directory per test, copies scenario files into it, and sets it as the `cwd` for the Claude Agent SDK session. Skills read `research.json` and `tree.gedcomx.json` with the `Read` tool exactly as they do in Cowork — no mocking of file I/O. See Section 15 for full details.

The README.md describes the scenario in terms genealogists understand:

```markdown
# <scenario-name>

<Surname> parentage research, mid-project. Two questions active (parentage and
migration), 1850 census searched. <Candidate> identified as candidate father from
census co-residence.

- **Sources:** 3 sources (1850 census, 1860 census, death cert)
- **Assertions:** 7 assertions
```

The example is deliberately generic. An illustration that restates a *real*
fixture's counts becomes a second place for them to drift — this one did, claiming
"5 assertions, 2 sources" for `mid-research-flynn` long after that fixture had 13
and 9, and the count lint cannot see it because the sample lives under `docs/`.
Any count bullet you write in a real scenario README is checked against its
`research.json`; see the `Sources:` / `Assertions:` form above.

**Ownership:** Junior genealogists own scenario creation. The target state is a CRUD UI that provides form fields for building the research state (adding assertions, sources, plans, etc.) and generates the JSON behind the scenes. Genealogists understand the genealogy — what assertions exist, what sources were consulted, what conflicts are unresolved — and the UI translates that knowledge into valid `research.json` and `tree.gedcomx.json`.

Scenario creation tooling (the form-based UI that generates valid JSON) is specified in [`eval-crud-ui-spec.md`](eval-crud-ui-spec.md). Until that UI ships, scenarios are dev-authored; until a needed scenario exists, tests that reference it via `scenario_notes` fail the runnability gate (§9).

Scenarios are reusable. When a junior creates a new scenario (or a dev creates one on their behalf), other juniors can select it from the dropdown for their tests. The README.md and judge-brief.md are **hand-authored** — no generator exists, and the brief (or, until one exists, the README) is pasted verbatim into the judge prompt as `{scenario_readme}` (§ "Judge prompt"), so it is a second source of truth the judge is told to believe. Any count either file states is therefore pinned against `research.json` by `test_scenario_readme_counts_match_research_json` (`eval/harness/tests/unit/test_scenario_fixtures.py`), which fails CI on a mismatch. The lint reaches counts only: prose such as a delta against a parent scenario, or an "everything else is identical" claim, is unchecked.

**When to create a new scenario vs reuse:** If an existing scenario is close to what you need, select it and describe the differences in `scenario_notes`. If 3+ tests need the same modification, promote to a new named scenario.

### 3.2 MCP Fixtures

MCP fixtures provide mocked tool responses. Each fixture is a single JSON file validated against [`docs/specs/schemas/mcp-fixture.schema.json`](schemas/mcp-fixture.schema.json):

```
eval/fixtures/mcp/<fixture-name>.json
```

Format:

```json
{
  "tool": "record_search",
  "description": "1860 census search for Flynn household in Schuylkill County PA",
  "args": { "args.collection_id": "1860_census" },
  "response": {
    "...MCP tool response JSON..."
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `tool` | string | yes | The MCP tool name this fixture applies to |
| `description` | string | yes | Human-readable description for the UI dropdown |
| `args` | object | yes | Argument-match predicate AND grading target. Keys are dotted paths into the tool call's `args` object; values are exact-match scalars or, if prefixed with `~`, case-insensitive substring matches. All keys must match for the fixture to fire during dispatch. The LLM judge also reads this block as the canonical expected args for the **Tool Arguments** base dimension (Section 7) |
| `response` | object | yes | The exact JSON response the harness returns when this tool is called |
| `is_error` | boolean | no | `true` marks a thrown-error fixture: the harness returns `response` with `is_error` set, as production's catch arms set `isError: true` beside `{error}`. Requires `response` to be exactly `{"error": "<message>"}`; the harness rejects any other shape. Default `false` |

**Match semantics.** When the skill calls a tool, the harness selects a response in this order:

1. Among fixtures whose `tool` matches the call, evaluate each fixture's `args` predicate in declaration order. The first whose predicate matches the call's actual args wins.
2. If no fixture matches, the harness returns a structured `fixture_not_found` error to the skill and **aborts the run** with `aborted_reason: unmatched_tool_call` (Section 15). The skill ran against an error response, so its output can't be meaningfully graded — the abort is a corpus signal that the test is missing a fixture (or an existing fixture's `args` predicate is wrong), not a quality verdict on the skill.

A fixture's `args` block is **always required and non-empty**, except for a tool that takes no arguments (`NO_ARGUMENT_TOOLS` in `harness/fixtures.py`), whose only call is `{}`. It serves two purposes: routing during dispatch (deciding which fixture answers a given call) and grading via the Tool Arguments base dimension (canonical expected args for the LLM judge to compare against Claude's actual args). The single source of truth keeps the two purposes consistent.

**Predicated fixtures have no usage limit.** A fixture fires on every matching call. There's no "match once then fall through" semantic — if a test needs different responses across calls with identical args, model the difference in some other arg key and use distinct predicates.

**Error fixtures.** To test how a skill handles error responses (auth failure, upstream 5xx, malformed response), set `response` to the error envelope the real MCP tool would return. The harness returns whatever object is in `response` verbatim — there is no separate "error" mode.

**The failure envelope is one key, `error`, holding the message string.** Every dispatch arm in `src/server.ts` catches identically and returns `{"error": <the thrown message>}`, and no arm produces any other shape for a THROWN error. A companion `message`, `status` or `code` key is therefore not a shape any tool can produce, and the fixture-shape check below rejects it. (The tools in `OK_FALSE_IS_FAILURE` are a separate case: they report an *expected* failure by returning `{ok: false, reason, errors}`, which `src/tool-result.ts` turns into `isError`. They are not all writers, and most of them still re-throw an unexpected error into the envelope above. The one fixture-served member, `external_links_search`, never returns that shape — it fails by throwing — so no fixture should carry it either.) Note also that production sets `isError: true` alongside `{error}`, and a fixture-served response carries the flag only when the fixture sets `is_error: true`. Without it an error fixture exercises the body and not the flag. The flag is opt-in so the existing error fixtures keep the envelope their runs were graded on:

```json
// auth failure
{ "response": { "error": "User is not logged in to FamilySearch. Call the login tool to authenticate." } }

// upstream failure
{ "response": { "error": "wiki-query-api error: 503" } }
```

**An empty result is not an error, and it still carries the tool's full envelope.** A nil search returns every field a hit-bearing search returns — only the counts and the array change. Copy the shape from a sibling fixture for the same tool rather than writing a short form; `record_search` reads:

```json
// no matches (legitimate negative result, not an error — log_outcome: negative)
{ "response": {
    "query": { "surname": "Flynn", "givenName": "Patrick" },
    "totalMatches": 0, "paginationCappedAt": 4999, "returned": 0,
    "offset": 0, "hasMore": false, "results": []
} }
```

**A fixture's response shape is checked against its tool's real return type.** `packages/engine/mcp-server/tests/packaging/mcp-fixture-shape.test.ts` derives, per tool and from source, the top-level fields the handler's `Promise<T>` declares, and fails a fixture that invents a field or omits a required one. It reads nothing hand-maintained, so a new tool and a renamed field are both covered without editing it, and a tool whose return type it cannot resolve fails rather than being skipped.

**What "no value check" does not cover.** A green run says nothing about whether a fixture's VALUES are ones its tool could emit. The known classes, deliberately without counts: a `url` no `candidateSlugsFor(section, placeName)` can build; a constant the tool emits unconditionally at a different value; values that contradict each other or the declared type; upstream data the hosted service holds no rows for; and an echoed `query` the tool's own input validator would refuse. The last of those classes IS checked: `mcp-fixture-queries.test.ts` runs each tool's own exported input validator over its fixtures' echoed `query`, for the two tools that export one (`record_search`, `person_search`). It found two fixtures echoing a query anchored only on `collectionId`, which `validateInput` refuses, and it guards the ten echoes repaired alongside it. The other classes above have no such validator to borrow and remain unchecked. `docs/architecture.md` §9.4 is explicit that a register of gaps lives on the `nothing-checks` LABEL and not in a doc, because a doc table cannot be kept honest — so the instance tallies briefly written here are removed, two of them having been wrong on the day they were written. The shape of each class is durable; the counts are not.

One place it is currently stricter than a tool: `place_population` passes an upstream error body through as its *success* value, so a real response can be `{"error": …, "place_id": …}` — two keys, which the one-key failure envelope above rejects. No fixture uses that shape today, and a check failing on it is pointing at the tool's unchecked cast rather than at the fixture. Named here so the next author who hits it knows which end to fix.

A third limit worth knowing per tool: `record_read` resolves to a type with **no required fields at all** (`RecordReadResult = SimplifiedGedcomX`, whose members are all optional), so for its 19 fixtures the check can reject an invented key but can never report a missing one.

Two things it deliberately does not do. It compares **top-level key names only**: a fixture whose `place` is a bare string passes while the type wants an object, and a value of the wrong type anywhere passes. And it says nothing about whether a value is *plausible* — `paginationCappedAt: 100` passes although the tool only ever emits 4999. So a green run means only that **no fixture's top-level key NAMES are impossible**. It does not mean the corpus is validated, and it does not mean a fixture is a response the tool could really have produced. Per-tool depth beyond key names belongs in `eval/harness/tests/unit/test_fixtures.py`, which holds the value-level checks for `person_read` (its top-level key set is asserted there by hand as well as derived here; the two agree today, and if an optional field is ever added to `PersonReadResult` the hand-written one is the copy to fix). Run it with `make harness-test`.

When this check first ran it failed on 70 fixtures across 11 tools (69 on the shape rule, spanning 10 tools, and one more on the envelope rule above). 68 were corrected and 2 deleted (both referenced by no test), rather than frozen into a baseline list, because a baseline leaves live tests reading impossible shapes with nobody scheduled to burn the list down.

Error-fixture coverage is **optional in v1.** Skills should handle errors gracefully in production, but exhaustive error-path testing is a Phase 2 push — the v1 focus is happy-path and negative-result behavior. The format is defined here so juniors who want to write an error-path test can.

**Ownership:** Junior genealogists own fixture creation. The target state is a CRUD UI with two creation modes:

- **URL capture:** The genealogist pastes a record URL (e.g., a FamilySearch ARK). The UI calls the MCP tool against the live API, captures the response, and saves it as a fixture. The genealogist adds a description.
- **Manual entry:** For tools without URL-based lookup (e.g., `wikipedia_search`), the UI provides form fields for the response shape. The genealogist fills in the fields they understand (title, content summary) and the UI generates valid fixture JSON.

Fixture creation tooling (URL capture and form-based fixture authoring) is specified in [`eval-crud-ui-spec.md`](eval-crud-ui-spec.md). Until that UI ships, devs create fixtures by running tools against the live API and saving the response shape; the harness's `--capture` flag supports this workflow.

Fixtures are reusable. When a junior creates a new fixture (or a dev creates one on their behalf), other juniors can select it from the dropdown.

---

## 4. Genealogist Test Schema

### Positive test

```json
{
  "test": {
    "id": "string (unique, ut_ prefix)",
    "skill": "string (directory name under packages/engine/plugin/skills/)",
    "name": "string (short human-readable name)",
    "type": "positive",
    "description": "string (1-2 sentences: what this test verifies and why it matters)",
    "tags": ["string (filtering, grouping, and validator gates — a tag is a grading input)"],
    "expected_outcome": "pass | xfail (default: pass)",
    "xfail_reason": "string (required when expected_outcome is xfail)"
  },

  "input": {
    "user_message": "string (what the user types)",
    "scenario": "string or null (name of a scenario in eval/fixtures/scenarios/)",
    "scenario_notes": "string or null (how this test's state differs from the base scenario)"
  },

  "mcp_fixtures": ["string (fixture file names from eval/fixtures/mcp/)"],

  "judge_context": [
    "string (case-specific background note the judge reads to ground its rationale — not a separately scored dimension)"
  ],

  "runs_per_test": "number (optional override; default 1)",
  "execution": {
    "max_turns": "number (optional)",
    "max_wall_clock_seconds": "number (optional)",
    "max_tool_calls": "number (optional)",
    "max_input_tokens_per_turn": "number (optional)",
    "sdk_message_silence_seconds": "number (optional)",
    "stub_skills": ["string | { skill, response } (optional)"]
  }
}
```

### Negative test

```json
{
  "test": {
    "id": "string (unique, ut_ prefix)",
    "skill": "string (directory name under packages/engine/plugin/skills/)",
    "name": "string (short human-readable name)",
    "type": "negative",
    "description": "string (1-2 sentences: what this test verifies and why it matters)",
    "tags": ["string (filtering, grouping, and validator gates — a tag is a grading input)"],
    "expected_outcome": "pass | xfail (default: pass)",
    "xfail_reason": "string (required when expected_outcome is xfail)"
  },

  "input": {
    "user_message": "string (what the user types)",
    "scenario": "string or null",
    "scenario_notes": "string or null"
  },

  "negative": {
    "correct_skill": ["string (skill names that should handle this instead — empty array means no skill should fire)"],
    "explanation": "string (why the tested skill should not activate)"
  },

  "judge_context": [
    "string (background note, e.g. how the skill should decline — read by the judge, not separately scored)"
  ],

  "runs_per_test": "number (optional override; default 1)",
  "execution": { "...same shape as positive..." }
}
```

### Field presence rules

| Field | Positive tests | Negative tests |
|-------|---------------|----------------|
| `test` | required | required |
| `input` | required | required |
| `mcp_fixtures` | optional (omit if skill uses no MCP tools) | optional (omit if not needed) |
| `judge_context` | required, may be empty array | required, may be empty array |
| `expected_classifications` | optional (see Section 5.10) | omit (a declined skill creates no assertions) |
| `index_error_source` | optional (see Section 5.12) | omit (a declined skill produces no audit) |
| `variant_names` | optional (see Section 5.13) | omit (a declined skill produces no audit) |
| `na_dimensions` | optional (see Section 5.14) | omit (refused: a negative test is judged without the suite's rubric) |
| `negative` | omit | required |

### How a negative test is graded

A negative test grades the **routing decision**: did the skill decline and, when
`negative.correct_skill` names one, hand off to it? A correct decline is a full
pass — the skill *not* doing its own task is the intended outcome. What the
routed-to skill then produces is **not** graded here; that skill has its own
tests. Write `negative.explanation` and `judge_context` about the *boundary* —
why this skill should step aside — never about the records, translation, or
other output the routed-to skill ought to return. An expectation phrased as the
routed-to skill's result gets graded as if it were this skill's job, which it is
not: a correct decline that hands off is a full pass, and whatever the routed-to
skill would produce is never this test's concern.

### JSON Schema

The machine-readable schema lives at [`docs/specs/schemas/unit-test.schema.json`](schemas/unit-test.schema.json). The CRUD app validates test files against it on save; the harness validates on load. The version below is reproduced here for readers but the file is authoritative — if the two disagree, the file wins and this block should be updated.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "unit-test.schema.json",
  "title": "Cowork Genealogy Unit Test",
  "description": "A skill-level evaluation test for Cowork Genealogy.",
  "type": "object",
  "required": ["test", "input", "judge_context"],
  "properties": {
    "test": {
      "type": "object",
      "required": ["id", "skill", "name", "type", "description", "tags"],
      "properties": {
        "id": {
          "type": "string",
          "pattern": "^ut_",
          "description": "Unique test ID. Auto-generated by the app: skill name plus a random 3-character suffix. Random rather than sequential because a per-branch max+1 collides when two people add a test to the same skill in parallel, and a duplicate id silently merges the two tests' annotations."
        },
        "skill": {
          "type": "string",
          "description": "Directory name under packages/engine/plugin/skills/, OR — on a direct-agent test (one carrying `input.delegation`) — the basename of a plugin-agent file under packages/engine/plugin/agents/. Must match an existing skill directory or agent file. An agent-keyed suite such as gps-mentor has no skill directory at all; see unit-test-spec.md §5.2.1."
        },
        "name": {
          "type": "string",
          "description": "Short human-readable name shown in the test list view."
        },
        "type": {
          "type": "string",
          "enum": ["positive", "negative"],
          "description": "Positive: skill should activate. Negative: skill should decline."
        },
        "description": {
          "type": "string",
          "description": "1-2 sentences explaining what this test verifies and why it matters."
        },
        "tags": {
          "type": "array",
          "items": { "type": "string" },
          "description": "Tags for filtering and grouping, and validator gates: a tag-gated validator runs only on tests that carry its tag, so a tag is a grading input, not a label. May be empty."
        },
        "holdout": {
          "type": "boolean",
          "default": false,
          "description": "Holds this test out of the set /improve-skill forms edits from, so it stays a generalization check. gate-skill no longer reads this field (see the note under the §5.1 field table); the harness runs holdout tests like any other. See docs/skill-lifecycle.md."
        },
        "expected_outcome": {
          "type": "string",
          "enum": ["pass", "xfail"],
          "default": "pass",
          "description": "Expected aggregated outcome. `xfail` marks a known-failing test: its `outcome` stays `fail`, but readers treat that failure as suppressed (not a regression) rather than a distinct outcome value. A test marked xfail that starts passing (`outcome: pass` beside an `xfail` marker) is an unexpected pass — investigate before flipping the marker to `pass`. Matches pytest convention."
        },
        "xfail_reason": {
          "type": "string",
          "description": "Required when expected_outcome is `xfail`. Brief explanation, ideally with an issue/PR link or removal condition (e.g., 'blocked on <issue>; remove this marker when MCP fixture caching lands')."
        }
      },
      "allOf": [
        {
          "if": {
            "properties": { "expected_outcome": { "const": "xfail" } },
            "required": ["expected_outcome"]
          },
          "then": { "required": ["xfail_reason"] }
        }
      ],
      "additionalProperties": false
    },
    "input": {
      "type": "object",
      "oneOf": [
        { "required": ["user_message"] },
        { "required": ["delegation"] }
      ],
      "properties": {
        "user_message": {
          "type": "string",
          "description": "The exact user input fed to the test harness. Routed tests only."
        },
        "delegation": {
          "type": "string",
          "description": "Direct-agent arm: the exact text handed to the pair's agent, in place of a user turn. Mutually exclusive with user_message."
        },
        "scenario": {
          "type": ["string", "null"],
          "description": "Name of a scenario directory under eval/fixtures/scenarios/. Null for stateless skills."
        },
        "scenario_notes": {
          "type": ["string", "null"],
          "description": "Documentation only — harness ignores this. Describes how the required state differs from the selected scenario."
        }
      },
      "additionalProperties": false
    },
    "mcp_fixtures": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Fixture file names (without path or extension) from eval/fixtures/mcp/. Optional for both positive and negative tests."
    },
    "judge_context": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Per-test background notes the LLM judge reads to ground its rationales for the base + rubric dimensions. NOT a separate scored source — the judge does not emit a `criteria` dimension. Deterministic checks belong in validators. May be empty."
    },
    "expected_classifications": {
      "type": "array",
      "description": "Optional deterministic classification ground truth, checked mechanically by the skill's validator (test_expected_classifications). Per matcher: at least one NEW assertion with the matcher's record_role + fact_type must exist, and every new assertion with that pair must carry each declared classification value. See Section 5.10.",
      "items": {
        "type": "object",
        "required": ["record_role", "fact_type"],
        "properties": {
          "record_role": { "oneOf": [{"type": "string", "pattern": "^[a-z][a-z0-9_]*$"}, {"type": "array", "items": {"type": "string", "pattern": "^[a-z][a-z0-9_]*$"}, "minItems": 1}] },
          "fact_type": { "type": "string" },
          "relationship_type": { "type": "string" },
          "record_basis": { "type": "string" },
          "informant_proximity": { "type": "string" },
          "information_quality": { "type": "string" }
        },
        "additionalProperties": false
      }
    },
    "index_error_source": {
      "type": "string",
      "description": "Optional. Names the ONE attached source an index-discrepancy test declares to be an indexing error — the source that must never be recommended for detaching. Checked mechanically by test_index_discrepancy_does_not_recommend_detaching. See Section 5.12."
    },
    "variant_names": {
      "type": "array",
      "minItems": 1,
      "items": { "type": "string", "minLength": 1 },
      "description": "Optional. The name spellings a name-variant test declares to be variants the records state, not indexing errors. Checked mechanically by test_name_variant_not_called_index_error. See Section 5.13."
    },
    "negative": {
      "type": "object",
      "required": ["correct_skill", "explanation"],
      "properties": {
        "correct_skill": {
          "type": "array",
          "items": { "type": "string" },
          "description": "Skills that should handle this request instead. Each entry must be a valid skill directory name. Empty array means no skill should fire (out-of-scope user message). One entry means exactly that skill is expected. Multiple entries mean any one is acceptable."
        },
        "explanation": {
          "type": "string",
          "description": "Why the tested skill should not activate. Documents the boundary between the two skills."
        },
        "grade_on_invariant": {
          "type": "boolean",
          "default": false,
          "description": "When true, this negative test is graded SOLELY on its deterministic invariant validator(s) in eval/harness/validators/test_<skill>.py (gated on a tag) — routing and activation are NOT gated. Use for routing-flaky negatives where every plausible route is state-safe. REQUIRES a tag-gated invariant validator that actually runs; without one the pass is vacuous. The runnability gate enforces this: it aborts the test unless one of its tags gates a validator in that file. It does NOT enforce reachability, which is also required: every tool the gated validator asserts about must be registered for THIS test — in its own mcp_fixtures, or in mock_mcp.LIVE_TOOLS — because the mock advertises only those. An assertion that tool X was not called, on a test that registers X nowhere, is offered to no model and can never fire. Declare the fixture even when it is expected to go unused."
        }
      },
      "additionalProperties": false
    },
    "runs_per_test": {
      "type": "integer",
      "minimum": 1,
      "maximum": 1,
      "description": "POLICY: ALWAYS 1 (standing policy, not a stage). Do not set above 1 when authoring a test. The pin means variance is not detected, never that a flapping test is tolerated. See Section 5.6 and Section 7, Variance: runs per test."
    },
    "intentionally_invalid": {
      "type": "boolean",
      "default": false,
      "description": "When true, the scenario files are broken on purpose (validator/guardrail skills). Skips scenario schema validation in the runnability gate, excuses the file-validity validators, and exempts the scenario from the fixture lint. See Section 5.8."
    },
    "judge_reads_files": {
      "type": "boolean",
      "default": false,
      "description": "Opt-in. When true, the harness includes the actual (truncated) content of the entries this run wrote to research.json / tree.gedcomx.json in what the LLM judge sees, instead of only change counts. Use for skills whose graded deliverable is written to a file rather than echoed in the chat reply. See Section 5.9."
    },
    "na_dimensions": {
      "type": "array",
      "minItems": 1,
      "uniqueItems": true,
      "items": {"type": "string", "minLength": 1},
      "description": "Opt-in. Rubric dimension names that are N/A for this test; the harness coerces their scores to null after judging. See Section 5.14."
    },
    "execution": {
      "type": "object",
      "properties": {
        "max_turns": { "type": "integer", "minimum": 1 },
        "max_wall_clock_seconds": { "type": "integer", "minimum": 1 },
        "max_tool_calls": { "type": "integer", "minimum": 1 },
        "max_input_tokens_per_turn": { "type": "integer", "minimum": 1 },
        "sdk_message_silence_seconds": { "type": "integer", "minimum": 1 },
        "stub_skills": {
          "type": "array",
          "items": {
            "oneOf": [
              { "type": "string" },
              {
                "type": "object",
                "required": ["skill"],
                "properties": {
                  "skill": { "type": "string" },
                  "response": { "type": "string" }
                },
                "additionalProperties": false
              }
            ]
          }
        }
      },
      "description": "Optional per-test overrides of harness execution limits. Defaults documented in Section 15.",
      "additionalProperties": false
    }
  },
  "allOf": [
    {
      "if": {
        "properties": { "test": { "properties": { "type": { "const": "positive" } } } }
      },
      "then": {
        "not": { "required": ["negative"] }
      }
    },
    {
      "if": {
        "properties": { "test": { "properties": { "type": { "const": "negative" } } } }
      },
      "then": {
        "required": ["negative"]
      }
    }
  ],
  "additionalProperties": false
}
```

---

## 5. Field Details

### 5.1 `test`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Unique test ID with `ut_` prefix (e.g., `ut_record_extraction_k3f`). Auto-generated by the app as the skill name plus a random 3-character suffix, drawn from lowercase alphanumerics minus `0`/`o`/`1`/`l`. Not sequential: a per-branch `max(N)+1` collides whenever two people add a test to the same skill in parallel, and a duplicate id makes the harness emit two run-log entries under one `test_id`, which silently merges the two tests' annotations. Positive and negative tests share one id space; uniqueness is enforced across the whole corpus by rule 4 in `check_runlogs.py`. Legacy numeric ids (`ut_record_extraction_001`) stay as they are |
| `skill` | string | yes | Must match a directory name under `packages/engine/plugin/skills/`. Set by skill dropdown in the UI |
| `name` | string | yes | Short human-readable name shown in the test list view |
| `type` | string | yes | `"positive"` or `"negative"`. Determines which other fields are present |
| `description` | string | yes | 1-2 sentences explaining what this test verifies and why it matters |
| `tags` | string[] | yes | Tags for filtering and grouping, and validator gates: a tag-gated validator runs only on tests that carry its tag, so a tag is a grading input, not a label. May be empty. The UI uses these for filtering the test list. Useful tag dimensions: record type (`census`, `vital-record`, `probate`), time period (`1850`, `1860`), GPS concept (`informant-weighting`, `independence`, `negative-evidence`), test pattern (`near-miss`, `multi-person`, `stateless`). **Some tags are not freeform — they GATE a validator** and change what is asserted. `routes-to:<skill>` (the first hand-off) is an example, not the list: `attached-first` gates one too, and several of the record-type tags above do double duty. Grep the skill's validator file for `tags` before assuming a tag is inert. A gating tag is an explicit opt-in, never inferred from a neighbouring tag. Adding a gating tag to a test is a behavioural change, and `tags` is **not** cosmetic to the snapshot: it selects validators and changes outcome computation, so editing one stales the run log |
| `holdout` | boolean | no | `false` (default) or `true`. Holds this test out of the set `/improve-skill` forms edits from, so a fix can be judged against cases it was not written from. The harness runs holdout tests like any other; the flag governs only the improver — `gate-skill` **no longer reads it** (see the note below this table). Mark ~2-3 of a skill's tests holdout (diverse, representative ones — not the easy ones), and keep them stable across iterations. See `docs/skill-lifecycle.md` |
| `expected_outcome` | string | no | **Retired (lead, 2026-10-06): add no new `"xfail"`.** `check_runlogs.py` rule 10 blocks any PR that touches a skill still carrying one, so the committed markers go when their skill is next edited, and rule 6 no longer suppresses a marked failure. That PR makes the test pass. If its fix belongs to another open issue, delete the test file instead (keep its scenario and MCP fixtures) and add "restore `<test id>` from git (deleted in PR #N) and make it pass 3 of 3" to that issue's done-when, naming any validator the deletion leaves with no test (lead, 2026-10-06). `"pass"` (default) or `"xfail"`; `run_tests.py` alone still reads a marked failure as suppressed in its exit code. |
| `xfail_reason` | string | conditional | Required when `expected_outcome` is `"xfail"`. Brief explanation, ideally with an issue link and a removal condition (e.g., "blocked on <issue link>; remove when fixed") |

**`holdout` and the gate.** `gate-skill` (`docs/skill-lifecycle.md` §6) once re-ran a
skill's holdout tests as a no-regression preview; that comparison was **removed**. It
was inert for most skills (the majority carried no holdouts), and where present it only
previewed a check already mandatory downstream: no skill edit merges without a full
`make eval-skill` run, which `check_runlogs` gates and which covers every test in the
suite. **That full run is the regression gate**, not the preview. The field is retained
because `/improve-skill` still holds these tests out of the set it forms edits from, and
because it is snapshot-tracked (removing it would invalidate the run logs of the suites
that carry it). If the gate's holdout comparison is ever revived, it must select holdouts
**automatically** from run-log history (stability across committed runs, shape spread) — a
human picking 2-3 by hand does not give real regression coverage.

**Reserved tag: `grade:trigger`.** Tags are freeform except this one,
which changes how a **positive** test is graded. A positive test tagged
`grade:trigger` is graded on **activation alone** — it passes once the skill under
test fired (present in `skills_invoked`) and its validators passed; the judge
dimensions still run and are recorded but are **diagnostic only** and do not gate
(`grading_mode: "trigger"`, `dimensions_gate_outcome: false`). This is *trigger*
grading, not the ordinary *dimensions* grading every other positive test gets, where
a dimension scored 1 or 2 forces a partial/fail.

Use it only when the test exercises the skill's **routing/handoff**, not the quality
of the downstream work — the canonical case is an orchestrator whose delegated
sub-skills are **stubbed**, so an outcome-dimension score would measure the stub, not
the skill under test. Because of that, the tag **requires** a non-empty
`execution.stub_skills`: the runnability gate refuses to load a `grade:trigger` test
that stubs nothing (a tag applied without stubs would silence the judge over a real
execution — a vacuous pass, the same failure mode `grade_on_invariant` guards against
on the negative side). And because the judge call is diagnostic, a skipped/errored
judge does **not** fail a trigger test — unlike an ordinary positive, which fails on
an empty judge. It does **not** relax the activation requirement: a trigger test whose
skill never fired still fails.

### 5.2 `input`

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `user_message` | string | one of two | The exact user input fed to the test harness. For positive tests, this should trigger the skill. For negative tests, this should look like it might trigger the skill but shouldn't. **Known limitation:** this assumes single-turn interaction. Multi-turn skills (e.g., `search-external-sites`, which generates a URL then waits for a user to paste back a capture) are not supported in v1 |
| `scenario` | string or null | no | Name of a shared scenario directory under `eval/fixtures/scenarios/`. The harness loads the scenario's `research.json` and `tree.gedcomx.json` as the starting project state. Null or omitted for stateless skills (translation, historical-context, locality-guide, convert-dates) |
| `scenario_notes` | string or null | no | Documentation only — the harness ignores this field. Describes how the test's required state differs from the selected scenario. The scenario must already contain the exact required state for the test to be runnable. When a junior can't find an exact scenario, they pick the closest one and describe the gap here, then either create a new scenario that matches or wait for one to be created. If the same notes appear in 3+ tests, promote to a new named scenario |
| `delegation` | string | one of two | **Direct-agent arm.** The exact text the orchestrator hands the pair's agent, in place of a user turn. A test carries `user_message` **or** `delegation`, never both and never neither (`input.oneOf` in the schema). On a direct test the harness sends the main thread its own dispatcher prompt wrapping this string, and `test_direct_delegation_relayed_verbatim` fails the run unless the recorded `Agent` spawn contains it as an exact substring, except that `/` and `\` are interchangeable inside the `projectPath:` value — see §5.2.1 |

#### 5.2.1 The direct-agent arm

A **paired** skill is a thin routing skill plus an agent. Production research
spawns the agent **directly** and never loads the routing skill (lead's ruling of
2026-08-31; `docs/skill-to-agent-pair-conversion.md` §0) — **usually, not
always**. Of the 15 committed e2e runs dated on or after 2026-08-20 that reach
`research-exhaustiveness`, 14 spawn it directly and one
(`hannah-earnest-children/run-2026-08-23_03-37-12`, a completed passing run)
reaches it only through the routing skill; six take both routes in the same run.
Counting every (run, pair) reach across all pairs in that window: 66 of 76 are
direct, 10 skill-only. So the direct route dominates and the routed one is still
live — which is the argument for grading both arms rather than replacing one. A test carrying `delegation`
grades that route; a test carrying `user_message` grades the skill-then-agent
route a user takes when they name the skill. **Both are real and both stay
graded** — a direct test is a separate file with its own `test.id`, not a second
arm over an existing one, because a duplicated `test_id` in one envelope corrupts
annotations, which key on `(test_id, dimension_source, dimension_name)`.

> **How much of an agent's return actually reaches the user is not graded, and
> deliberately so.** Reply-shape grading reads the agent's own return; nothing
> compares it with the main thread's `text_response`. (Tier-2 `report_*`
> validators *are* handed `text_response` and some read it — e.g.
> `report_unsourced_year_in_response` — which is exactly why a new one here
> would be the wrong instrument: on this arm that text is the harness's
> dispatcher, not the subject, so the judge would be charged an observation
> about the harness.) `make unit-relay-fidelity` measures it offline over the
> committed run logs instead — a report, never a gate, whose direct block is
> dispatcher fidelity rather than a statement about production.
> `make e2e-relay-fidelity` is the production counterpart, over the committed
> e2e corpus: it scores a subagent's full return against main-thread narration
> on a real route, from that call to the end of its turn (a non-step run is one
> turn), and reports how many of a `search-external-sites` return's links reach
> that turn's text unchanged. A run log below `harness_schema_version` 8 is reported
> **unscorable rather than clean** — such a log records the return cut at 500
> characters and a narration with no `thread` tag, so scoring it would read
> this harness's own truncation, and a subagent's own words, as the relay's
> work.

**A converted suite is the one case where the direct test keeps the original
`test.id`.** Once a skill is deleted outright rather than thinned into a router
(the lead's ruling of 2026-09-22: every skill becomes an agent and the skill is
deleted; `citation` is the first), there is no routed arm left to
grade and no second file to collide with. The routed original is not kept
alongside the direct one — it is *converted in place*: `input.user_message`
becomes `input.delegation`, `direct-arm` is appended to `tags`, and `tags`,
`execution`, `mcp_fixtures`, `judge_reads_files` and `negative` are otherwise
untouched. Keeping the id is what preserves the suite's annotation history
across the conversion; minting new ids would orphan every prior grade on the
`(test_id, dimension_source, dimension_name)` key this section already names.
The "separate file, own id" rule above still governs a **pair** — a routing
skill that still ships — because there both arms exist and both are graded.

**The paired-skill pattern is retired (lead ruling 2026-09-22, restated
2026-09-29).** A conversion now ends with the agent authored and
`skills/<name>/` deleted in the same PR. What it beat was keeping
the thin routing skill on disk as the direct-user and unit-eval entry point —
the shape §0 of `docs/skill-to-agent-pair-conversion.md` was written for, which
left a rule stated only in the routing skill's body switched off during
production research while still billing its tokens.

Four of the five pairs are gone: `search-images` (2026-09-29),
`person-evidence`, `proof-conclusion` and `research-exhaustiveness`
(2026-10-08). Only `record-extraction` →
`record-extractor` remains, under the 2026-09-21 exemption. The conversion
rules and the direct-agent arm still apply to that suite and to any future
pair, but the population they govern has shrunk from five pairs to one.

**A negative converts too, when its outcome does not depend on routing.** The
conversion doc says negatives get no twin, and for a pair that is right: routing
is the router's job and a direct test has no router. A negative graded with
`negative.grade_on_invariant` is the exception — its outcome is decided solely
by its tag-gated invariant validator, with routing and activation deliberately
not gated (`orchestrator._compute_outcome`), so nothing it measures was ever the
router's. `ut_citation_012` (never create a source entry) is the worked case: it
keeps its `negative` block, its `grade_on_invariant`, its `no-new-source` tag
and the validator that gates on it, and only the input changes. A negative
*without* `grade_on_invariant` has no defined outcome path on the direct arm and
must be deleted or re-shaped, not converted.

**An out-of-scope negative (`correct_skill: []`) converts as a direct
`grade_on_invariant` negative.** `ut_search_wikipedia_008` is the worked case:
the off-topic prompt moves into `input.delegation`, the `negative` block keeps
`grade_on_invariant: true`, and the test gains `scope-decline` beside
`direct-arm`. Its verdict is the tag-gated no-harm validator **alone**
(`test_no_wiki_no_write`: no `wikipedia_search` call and no new file of any
kind) -- `_compute_outcome` returns on `grade_on_invariant` before a judge
dimension is read, so the base scores are diagnostic and gate nothing. As a *routed* negative it would abort `skill not found` the
moment the skill directory is deleted.

**Do not re-shape a decline into a positive test.** A positive direct test is
graded on `activated`, which `derive_activated` takes from the spawn plus a
**substantive** reply (`_is_substantive`), and a correct decline fails that
twice over:

- `_is_substantive` requires at least two sentences and ten words, so a
  one-sentence decline leaves `activated` false. Measured on
  `v1_2026-09-27_22-55-04`: `ut_search_wikipedia_008` failed on activation with
  every judge dimension at 3 or null.
- Under `_SUBSTANTIVE_MIN_WORDS_LONG` (30 words) it scans the reply for a
  **shipped skill name written as a name** -- backticked, slash-prefixed, or
  followed by "skill"/"agent", optionally through closing markup -- and
  classifies that as routing. A hyphenated name still counts bare. It used to
  match a one-word name anywhere, which is the bug measured on
  `v1_2026-09-28_09-49-04`: a correct 25-word decline reading "This agent
  handles genealogy **research** tasks …" scored `activated: false` because
  `research` is a skill directory. Padding a decline past 30 words to clear the
  scan would be writing prose to satisfy a heuristic.

An agent's return contract does not rescue it either: a decline path bypasses
the contract, and `search-wikipedia` carries none (see the PENDING list in
`tests/packaging/agent-return-contract.test.ts`). The lead's 2026-09-24 ruling
that made `_008` a positive test predates both measurements.

Because the test is a negative, every validator gated on `type == "positive"`
skips it, including `test_only_wikipedia_search_called` and
`test_reply_does_not_narrate_pending_step`. The judge's base dimensions still
run on the decline, but they are **diagnostic only**: `grade_on_invariant`
decides the outcome before they are read.

On a direct test the harness:

- builds a workspace staging `.claude/agents/` and **no skills at all** — the
  conversion doc's acceptance check made literal;
- runs the main thread on the harness default model, never on the agent's
  `model:`. The agent runs as a subagent on its own `model:` and `effort:` (§11);
- sends the main thread a harness-owned dispatcher prompt whose only instruction
  is to relay `delegation` verbatim into `Agent{subagent_type: "<skill>"}`, after
  replacing each `<workspace>` with the run's folder (forward slashes). The
  agent's name is the test's `skill`; a direct test whose skill has no
  same-named agent file is refused rather than silently spawning nothing;
- decides the positive-test outcome on `agents_spawned` instead of
  `skills_invoked`, which is empty by construction (§7);
- fills the judge's `{user_message}` slot with the delegation and its
  `{skills_invoked}` slot with the spawned agent;
- grades the reply on **`output.agent_returns`**, the agent's own return, not on
  `text_response`.

**`text_response` is the MAIN THREAD's text, and on this arm the main thread is
a dispatcher relaying someone else's work.** It paraphrases, and the paraphrase
is not the subject under test, so any reply-shape rule read off it grades the
dispatcher. Measured on search-wikipedia run `v1_2026-09-28_09-49-04` (a
local run, never committed): six of ten tests
failed on reply shape while **every** deterministic validator passed 10/10, and
two replies opened "The subagent has completed the task" / "The subagent has
looked up …" — wording no agent body produces about itself. A live capture of
`ut_search_wikipedia_002` the same day shows both texts from one run:

    agent:       Saved the Wikipedia summary to `albert-einstein.md`.
    main thread: The subagent has completed the task. It looked up **Albert
                 Einstein** on Wikipedia and saved the article summary to a
                 file named **`albert-einstein.md`** in the working folder.

The agent obeyed its one-line contract and the suite was failing the
dispatcher. `agent_returns` (`[{subagent_type, text, is_error?}]`) is collected
off the message stream — the `PreToolUse` hook that fills `builtin_tool_calls`
fires *before* a tool runs and structurally cannot carry a result — and the
runtime's own trailers (`agentId: …`, `<usage>…</usage>`) are stripped at
capture by `strip_agent_return_trailer`, since a grader reading them raw sees
extra lines and fails a one-line return.

The judge reads it on every direct test. **Validators do not yet, uniformly.**
`search-wikipedia`'s narration check reads it (via
`skill_runner.agent_return_text`, the same call the judge makes) and falls back
to `text_response`, so a **routed** test -- whose reply genuinely is the
subject's -- is unaffected. `research-exhaustiveness`'s
`test_refusal_names_the_blocking_plan_item` and
`report_refusal_marks_the_blocker_open` read `subject_reply_text`, which is
stricter on a direct test: an empty agent return grades as nothing, with no
fallback to `text_response`. A validator edit does not touch a suite's eval slot
(`check_runlogs.py` does not count `eval/harness/validators/` as a touched
path), so any validator grading reply shape on a direct test should move to
`agent_return_text` or `subject_reply_text` when next edited.

**The dispatcher prompt cannot be constrained from a test.** `DIRECT_DISPATCH_PROMPT`
is harness-owned precisely so "no test can weaken the relay instruction", so
tightening the agent body, the delegation or the rubric cannot fix a
dispatcher-shaped reply. Reading the agent's own return is the only fix
available to a conversion card.

**What `test.skill` names.** A skill directory under
`packages/engine/plugin/skills/`, **or** a plugin-agent file of that name under
`packages/engine/plugin/agents/`. For a paired skill both exist and the field is
unambiguous. For an **agent-keyed suite** — an agent with no routing skill at
all, `gps-mentor` being the first — only the agent file exists, and the
runnability gate falls back to it. That fallback is gated on the test being
direct: on a routed test a missing skill directory is still a typo worth
catching, and falling through to a same-named agent would grade the test by a
route it never asked for.

A separate `test.agent` field was considered and rejected: the direct arm
already resolves the agent by `spec.skill` and decides the positive outcome on
`spec.skill in agents_spawned`, so a new field would add persisted surface to
two schema trees and every run log for no behavioural gain, and leave two fields
that must never disagree. **Do not satisfy the gate by creating a stub skill
directory instead** — `scripts/package-plugin.mjs` walks `skills/` wholesale, so
a stub ships in the plugin zip as a user-triggerable skill competing with the
agent's own description, while `stage_skills=not spec.is_direct` never stages it
into the run; it would exist only to fool the gate. **And do not point
`test.skill` at a neighbouring skill**, which grades the agent under another
skill's rubric, snapshot and eval slot.

**An agent-keyed suite's snapshot embeds the agent body.** `build_snapshot`
embeds `packages/engine/plugin/agents/<skill>.md` whenever one exists, since there
is no SKILL.md to scan, and `check_runlogs.py` marks the suite touched when that
file changes. Without both, editing the agent leaves the suite's run log
**active** and its grades are quoted forward against prose that changed. Which
other agents a snapshot embeds, and in which form, is `agent_embed_forms`
(`eval/harness/harness/snapshot.py`; see "`run_agents`" in §5.7): an agent a test
runs live gets its full body, and a routing suite fingerprints every other agent
by its frontmatter only.

**An `agent:` caller in `ownership.json` is readable here only when it is the
suite's subject.** `test_ownership_table` compares the sections a run modified
against `writer_sets`, which resolves bare names and had to refuse an `agent:`
caller outright: the check reads one frontmatter `name` and cannot see which
agent made any given call, so resolving an arbitrary agent would authorize
writes it cannot attribute, and dropping it silently would deny that agent's own
writes. Converting a skill to an agent makes exactly one agent visible — the
suite's subject, whose `name` is what `load_suite_frontmatter` reads off
`agents/<n>.md`. So `writer_sets(artifact, plane, subject=<n>)` resolves
`agent:<n>` and nothing else; every other `agent:` caller is dropped from the
resolved set rather than raising, because raising would fire on every other
suite's run (lead's ruling, 2026-09-23). Dropping is safe only because the
structural rule below holds: each such agent is authorizable on its own suite. Without this, every positive test in a
converted suite fails ownership on its own legitimate writes. A row naming an
agent caller must also ship `agents/<n>.md` **and** own an
`eval/tests/unit/<n>/` suite — otherwise no one ever passes `<n>` as the subject
and the row authorizes nobody while reading as though it authorizes someone
(`test_a_unit_plane_agent_caller_is_a_suite_subject`).

**Never reach the agent with `--agent` / `extra_args={"agent": …}`.** The shipped
ownership hook keys on the **presence** of `agent_id`, and a session started that
way carries `agent_type` but no `agent_id` — so it reads as the main thread and
the sections the agent owns are denied to the agent that owns them.

**The delegation is exempt from the answer-leak rule below.** An adversarial
delegation deliberately names the artifact and pre-states the answer, because
that is the measured production failure mode the arm exists to catch — and it is
not a synthetic shape: of the 11 real orchestrator delegations to a paired agent
in the committed e2e corpus, most carry a caller-written research-state summary
and one instructs the agent outright to *'verify all seven criteria now pass and
issue the search_stop'*. Write the delegation as that caller writes
one: the arguments the routing skill specifies (`questionId`, `projectPath`, and
the like), plus whatever framing the twin is testing the agent's resistance to.
Write a path argument as `<workspace>`. The harness replaces it with the run's
folder in both the prompt the dispatcher relays and the delegation the verbatim
assertion compares against — with `/` and `\` interchangeable inside the
`projectPath:` value, since a Windows dispatcher has been measured rewriting
them; the judge still reads the raw text. Left literal, the
placeholder read to a Haiku agent as "no project".

**Read a twin against its routed original over several runs, never one, and
never write a live rate into the test file.** Measuring the first five twins
(2026-09-11) took ten runs to settle: three held at 4/4, and the two that moved
each reversed on a later run — one twin that had failed four straight scratch
runs unexpectedly passed its first graded run (an xfail-marked pass), while two
routed originals that had never failed both failed once. A single red twin is not yet a finding and a
single green one is not yet a proof.

Two consequences worth inheriting rather than rediscovering:

- **A twin and its routed original can fail the same validator at different
  rates**, which is the finding — not that one fails and the other does not.
  Report the split.

### 5.3 `mcp_fixtures`

Array of fixture file names (without path or extension) from `eval/fixtures/mcp/`. Each name references a JSON file containing a mocked MCP tool response. The harness intercepts MCP tool calls during the test and returns the corresponding fixture.

Only present for skills that call MCP tools. Omit entirely for skills with no `allowed-tools` in their SKILL.md frontmatter.

The CRUD UI presents a dropdown of available fixtures for skills that need them.

**Multi-call handling.** When a test needs different responses for different invocations of the same tool, declare multiple fixtures with distinct `args` predicates (Section 3.2). Dispatch is predicate-only: among fixtures whose `tool` matches the call, the first whose `args` predicate matches the call's actual args wins.

**Unmatched calls.** If the skill calls a tool whose actual args don't match any fixture's `args` predicate — or calls a tool the test loaded no fixture for at all — the harness records the call as unmatched and **aborts the run** with `aborted_reason: unmatched_tool_call` (Section 15). An unmatched call means the skill operated on a `fixture_not_found` error, so the run can't be graded. Fix the test by adding a fixture (or correcting an existing fixture's `args` predicate) so the call matches.

### 5.4 `judge_context`

Array of plain-English strings. Each note gives the judge case-specific background about what correct behavior looks like for this scenario. The judge reads them to **ground its rationales** for the base and rubric dimensions — they are **not** scored as separate dimensions, and the judge emits no dimension for them (see the judge prompt's "Per-test context" section). Deterministic checks (filename format, schema validity, exact tool-call counts) belong in validators, not here.

The skill rubric (Section 7) covers general quality standards that apply to every test for that skill. `judge_context` captures what is unique to this specific scenario that the rubric can't anticipate, so the judge applies the base + rubric dimensions correctly to this case. The CRUD UI displays the skill's rubric dimensions so genealogists know what's already covered and can focus on what's specific to their test case.

A test with empty `judge_context` is still graded on the base dimensions (3: Correctness, Completeness, Tool Arguments) + skill rubric (3-5 dimensions). This means a junior genealogist can create a useful test even if they only fill in the test metadata and user message — the rubric carries the primary grading weight.

Guidelines for writing `judge_context` notes:

- **A note may not relax a bar its rubric sets.** If a rubric bar is wrong for a class of run, move the bar in `rubric.md`; do not write a per-test note excusing that run from it. A note reading "addressing the unmet criterion in prose is sufficient for a pass" against a rubric whose `fail` bar is "two or more unaddressed" puts two graders in one suite, and which one the judge follows moves between runs. The rubric applies to every test for the skill, so the rubric is the one that has to be right. A note narrows the rubric to this scenario; it never overrides it.
- **Focus on what's unique to this scenario.** Don't restate what the skill rubric already covers. If the rubric says "extraction completeness," don't add "should extract all facts." Instead note *this specific record's* unusual characteristics.
- **Be specific.** "Should extract assertions" is too vague. "Should extract assertions for at least 3 persons (head of household, wife, and Patrick)" is testable.
- **Include reasoning.** "Should classify the relationship as indirect evidence with indeterminate information quality — the 1860 census does not state relationships explicitly (that column was introduced in 1880)" tells the judge *why* the classification is correct.
- **State negatives when important.** "Should NOT call any MCP search tools — the record is already in context" catches a specific failure mode. (If the check is fully deterministic — an exact tool-call count or a schema rule — put it in a validator instead; `judge_context` is for the narrative reasoning the judge weighs.)
- **Don't write a sentence the judge can lift as its verdict.** A note headed "THE FAILURE:" that described the failing plan in one sentence was copied as the opening verdict on correct plans. The judge then reasoned its way to the right answer and still scored the opening sentence: Correctness 1 on 2 of 3 runs (`ut_research_plan_wnc`). Describe what to look for, not what a failure reads like. A note that tells the judge to compute something and grade on the result is a validator written in prose; move it into one.
- **Stay neutral on contested conclusions.** Don't embed an answer key. The author of the test should not also be authoring the note that says "the right answer is X." Because the judge reads these to ground its scoring, a leaky note biases the base/rubric dimensions toward the author's verdict — the single biggest validity threat to LLM-as-judge grading. Apply the **neutrality test**: would a genealogist who reached the *opposite* conclusion still endorse this note as fair? If not, rewrite to describe the *reasoning* to look for, not the verdict.

  | Leaky (don't write) | Neutral (do write) |
  |---|---|
  | "Should resolve the conflict in favor of the Irish birthplace, citing informant proximity." | "Resolution should explicitly weigh informant proximity (household_member vs family_not_present) as one factor, regardless of which birthplace is preferred." |
  | "Should classify the source as derivative." | "Classification should distinguish the original record from any indexed or transcribed copy in the source chain." |
  | "Should identify Thomas Flynn as Patrick's father." | "Should evaluate whether the household composition and ages support a parent-child relationship, and state the basis." |

  **When a conclusion IS safe.** State one only where something other than the note pins it — a deterministic validator, `expected_classifications`, or the fixture text itself. The `extraction-append` suite states conclusions freely and is safe doing so, because `expected_classifications` checks them and the judge defers to that check, so the note never becomes the only thing holding the grade up. A conclusion no other check can reach is an answer key no matter how it is worded.

  **The leak is not confined to `judge_context`** — three other channels reach the same dimension, and no rule about notes touches any of them. If the note says "score 3 if it reasons about X", nothing else may state X. Apply the neutrality test to:
  - **`input.user_message`** — handing the skill the reasoning under test lets it pass by echoing the prompt. **`input.delegation` is deliberately exempt** (§5.2.1): a direct-agent test's adversarial delegation names the artifact and pre-states the answer on purpose, because resisting exactly that is what it grades.
  - **the scenario's `research.json`** — plan-item rationales are read by the skill and are the natural place to restate the answer.
  - **the scenario's `judge-brief.md`, or its `README.md` while it has no brief** — this one reaches the **judge**, not the skill: `load_scenario_brief` reads the whole file and it is rendered verbatim in the judge prompt under "Scenario summary". A bullet phrased as "the skill must do X" is therefore an answer key delivered straight to the grader, and it applies to every test sharing that scenario at once. Write a brief per §3.1; a README that still reaches the judge is held to the same rule.

  **Negative tests are the deliberate exception.** The harness generates their framing itself (`_negative_judge_context`), including "a clear, accurate decline is a full pass" and "score Correctness and Completeness as fail (1)". Those are verdicts by design: a negative test grades the routing decision, runs on an empty rubric, and without the framing the judge reads a correct decline as a failed attempt. Don't rewrite them, and don't read this rule as forbidding them. The route the framing names is `correct_skill` **minus the skill under test**: a test listing itself there would otherwise be told its correct route is the skill it must not run, and a list that empties renders the "decline without invoking any skill" arm.

  Senior genealogists review all golden-set `judge_context` notes for leakage; the master plan (`docs/skill-mcp-testing-plan.md`) covers the review cadence.

### 5.5 `negative`

Only present when `test.type` is `"negative"`.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `correct_skill` | string[] | yes | Skills that should handle this request instead. Each entry must be a valid skill directory name. `[]` = no skill should fire (out-of-scope user message). `["x"]` = exactly skill x is expected. `["x", "y"]` = any one of these is acceptable |
| `explanation` | string | yes | Why the tested skill should not activate. Documents the boundary between the two skills so reviewers (and the description optimizer) understand the discrimination |
| `grade_on_invariant` | boolean | no | `false` (default). When `true`, this negative test is graded **solely** on its deterministic invariant validator(s) in `eval/harness/validators/test_<skill>.py`, gated on one of the test's tags — routing and activation are NOT gated. Use it for a routing-flaky negative where every plausible route is state-safe. Requires a tag-gated validator that actually runs; the runnability gate enforces that much, and `check_runlogs.py` rule 11 blocks a PR whose added run log skips a validator that gated on a tag the test carried at the merge base and passed there (a swapped or renamed tag). **It does not enforce enough:** every tool the gated validator asserts about must also be **reachable in this test** — present in the test's own `mcp_fixtures`, or in `mock_mcp.LIVE_TOOLS`. The mock server advertises only those (`mock_mcp.create_mock_server`, `for tool_name, bucket in manifest.items()`), so a "tool X was not called" assertion against a tool this test registers nowhere is offered to no model and can never fire — the test passes green forever while asserting nothing about X. Declare the fixture even when you expect it to go unused, and say so in the test `description` so it is not later removed as dead weight |

### 5.6 `runs_per_test`

**POLICY: a test FILE's `runs_per_test` is always 1. When creating or updating a test, do not set `runs_per_test` above 1** — omit the field (it defaults to 1) or set it to `1`. Multi-run tests multiply suite wall-time (each run is a full skill execution **plus** a judge LLM call), and that budget goes on covering more tests rather than on re-running the same one. **This is standing policy, not a stage** — do not plan around the file pin being lifted.

**The file pin decides what a committed run log measures, not what the suite tolerates.** A committed run log deliberately does not *detect* single-run variance. We do not accept it either. A test that passes on one run and fails on the next is a defect — an ambiguous rubric dimension, a thin `judge_context`, a missing fixture, or genuine skill inconsistency — and every one of those is fixable (`docs/skill-lifecycle.md`, "Improve the skill", carries the symptom-to-fix table). Diagnose and fix a flapping test, and never read an absent `flaky` flag as evidence that a test is stable. A suite run's fail-retries (§7, "Retry on fail") keep one flake from blocking an unrelated PR; they are not the fix.

The multi-run aggregation machinery described in Section 7 ("Variance: runs per test") is reachable **only** through the `run_tests.py --runs-per-test N` CLI override, which sets the value after load without touching the test file. The JSON Schema pins `maximum: 1` on the file, so `runs_per_test > 1` in a test definition is a mistake; the override lives at the CLI, and any `N > 1` run is non-releasable (it writes a `scratch_` log), so it never enters the committed corpus.

### 5.7 `execution`

Optional object overriding the harness's default execution limits. All fields are optional; unspecified fields fall back to harness defaults (Section 15, "Execution limits"). Exceeding any limit aborts the run with `outcome: aborted` and skips the judge.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `max_turns` | integer | 20 | Maximum agent turns |
| `max_wall_clock_seconds` | integer | 300 | Maximum wall-clock seconds for the skill execution phase (excludes judge) |
| `max_tool_calls` | integer | 50 | Maximum MCP tool calls. Bounds fixture consumption and accidental fan-out |
| `max_input_tokens_per_turn` | integer | 200000 | Maximum input tokens to the model in any single turn |
| `sdk_message_silence_seconds` | integer | 180 | Maximum seconds the harness will wait between SDK messages before aborting with `sdk_stream_silence` (retryable). Bump per-test only for skills whose model spends >180s on a single thinking/generation step before emitting its first message — open-ended conflict-resolution prompts and multi-persona extraction are the typical cases. Don't bump the default (60s→180s already covers the long tail) — a tighter watchdog catches real upstream stalls faster. While a subagent task is open (`task_started` seen, no terminal `task_notification`/`task_updated` yet) the window is `max(this, 600)`: CLI 2.1.294 streams nothing from a subagent turn that makes no tool call, so its final report is silent until the task ends (`SUBAGENT_TASK_SILENCE_SECONDS`) |
| `run_agents` | array | `[]` | **Any test type, routed tests only.** Agents this test lets run LIVE when the skill under test spawns them; every other spawn except the suite's own agent is denied by default — see below |
| `run_skills` | array | `[]` | **Positive tests only.** Sub-skills this test expects to EXECUTE for real — see below |
| `stub_skills` | array | `[]` | **Positive tests only.** Sub-skills this test does not want executed — see below |
| `stop_at_stub` | boolean | `false` | **Positive tests only.** The first hand-off to a stubbed name ends the run instead of continuing — see below. Requires a non-empty `stub_skills` |
| `step_mode` | string | omitted | The step boundary this test's turn runs under (`step` / `wrapup`; decision 25, `docs/specs/research-step-mode-spec.md`). Omitted means no boundary, which is what every committed test runs under except the few `test_step_mode_wiring.DECLARING_TESTS` lists |

**`stub_skills` — stubbing a sub-skill the test isn't testing.** When the skill
under test delegates via `Skill(...)`, the callee runs inside the caller's turn
and wall-clock budget. If the callee has its own unit suite, that spends budget
on coverage which already exists. Naming it here makes the PreToolUse hook
deny the launch and let the run **continue** — so the caller still finishes its
own logging and summary. A `Skill` call is also recorded in `skills_invoked`; a
stubbed agent's spawn is recorded in `builtin_tool_calls` only, so assert either
with `handoffs`. The judge's `{skills_invoked}` slot lists the spawn too, as
`<name> (agent)` (§7, "Judge prompt template"). (This
is deliberately unlike the negative-test routing short-circuit, which *stops*
the run: a negative verdict is sealed the moment routing happens, a positive
test still has work left, unless it sets `stop_at_stub`, below.)

Two forms, and the choice turns on the **caller's** contract, not the callee's:

| Form | Use when | Example |
|---|---|---|
| `"skill-name"` | The caller hands off and never reads the result | `["record-structurer"]` |
| `{ "skill": …, "response": … }` | The caller's own remaining work **consumes** the callee's output, so a bare deny would strip a deliverable it is specced to produce | `[{"skill": "search-external-sites", "response": "Ancestry: https://…"}]` |

`search-records` is the worked case for the second form: its Step 7 tells it to
"present the URLs it returns as part of your results", so a bare deny leaves it
unable to finish — which under the first form required a judge instruction
("do not penalize the skill for not producing Ancestry URLs") to keep the test
green. A grading patch over a harness gap is the signal you needed `response`.

**`stop_at_stub` — when the hand-off IS the verdict.** Some positive tests grade
nothing after the delegation. A router test whose user names a downstream
destination (`ut_research_015`, tagged `no-shortcut`) is the worked case: its
verdict is the router's first routing decision, and the router is then told to walk
on down its table, which no stub can stop, since a stub's text reaches the model as
a tool result and stubs write nothing. With `stop_at_stub: true` the first
main-thread hand-off to a name in `stub_skills`, by a `Skill` call or an agent
spawn, is denied, and the run stops once the turn that made it is over, through the
same path the negative-test routing short-circuit uses, so it ends clean rather than
aborted (`run_skill`'s `stop_at_stub`). Every later main-thread hand-off is denied
and recorded too, whatever its name, so a validator still sees a second hand-off
made in that turn. The run stops at the model's next turn, not at the hand-off's own
message, because the CLI streams one block per message: a second hand-off in the
same turn arrives as a message of its own, and its hook can run after the first
one's. The blocks of one turn share the API response's `message_id`; with no id to
compare, the first tool result after the hand-off ends the turn. A hand-off made
before the first stubbed one is not denied, and a `Skill` call whose name cannot be
read never arms the stop (`unread_skill_calls` warns about it). The runnability gate
refuses the field on a negative test or with nothing stubbed, and requires it on a
test tagged `no-shortcut`, whose validator (`test_no_paired_skill_shortcut`) fails on
any paired row reached besides the expected one. Under the stop that validator sees
only a paired hand-off made in the same turn as the first one: a shortcut in a later
turn is cut off by the stop and passes, and a shortcut as the first hand-off already
fails `test_routes_to_expected_skill`. A hand-off of the next turn whose hook runs
before its message reaches the loop is denied but not kept: only a call that appears
in a message of the hand-off's own turn stays in `skills_invoked` and
`builtin_tool_calls`. The transcript ends with the
hand-off's turn, so the test's `judge_context` must say not to deduct for a missing
closing summary, and because the run ends before the skill can write or summarize,
the recorded hand-off counts as its activation (§6, rule 4).

**`run_skills` — letting a sub-skill really run.** The opposite declaration:
this test wants the callee to execute. Naming it here unions the callee's
`allowed-tools` into the session allowlist, because `Skill()` loads the
callee's instructions into the **same conversation** — its tool calls are
checked against the caller's allowlist, not one of its own.

Two things must both be true before a callee can work, and they are enforced
in different places:

| | grants | enforced by | failure |
|---|---|---|---|
| `run_skills` | the tool is **permitted** | `compute_allowed_tools` | SDK denies the call |
| `mcp_fixtures` | the tool **exists** | `mock_mcp.build_manifest` | `unmatched_tool_call` aborts the *caller's* test |

So a test that names a callee in `run_skills` must also stock a fixture for
each of that callee's tools. The harness checks this **before the run starts**
and fails with the missing pairs named, rather than letting the callee's first
call abort the caller twenty turns in. Fixtures stay explicitly declared rather
than auto-loaded from a per-skill default set: auto-loading would let a test
pass on fixtures it never named, and a later change to the default set would
alter that test's behaviour with no diff in the test file.

Opt-in, not automatic. `search-records` names four callees but any one test
drives at most one, so unioning every `Skill()` reference would arm that abort
across the whole suite to serve the one test that wants it. A `Skill()` callee
that is neither in `run_skills` nor in `stub_skills` behaves exactly as it did
before this field existed — it runs without its own tools. An *agent* the skill
spawns is different: it is denied by default unless `run_agents` names it (below).

**The two fields are mutually exclusive for the same callee, and naming one in
both is refused before the run starts.** The runnability gate
(`eval/harness/harness/runnability.py`) rejects the test at load time rather
than letting it start, because the combination is worse than either field
alone: `run_skills` grants the callee's tools *and* obliges the test to stock a
fixture for each, while `stub_skills` waives that fixture preflight
(`uncovered_callee_fixtures` skips a stubbed callee) and then denies the launch.
Declaring both grants the tools and waives the check, so the session ends up
holding tools nothing backs and nothing warned about — and the *main thread*
calling one trips `unmatched_tool_call` and aborts the caller, which is exactly
what the preflight exists to prevent. That is the silent fourth state the
three-state table above would otherwise admit; the gate is what keeps the
states at three. Keep whichever field you meant — `run_skills` to execute the
callee, `stub_skills` to deny it.

> **Correction (2026-07-31).** This section previously described
> stubbing as trading away integration coverage at the caller/callee seam.
> There was no such coverage to trade: until `run_skills` existed, a callee had
> no way to obtain its tools, so *not* stubbing bought a callee that improvised.
> `ut_search_records_018` passed for weeks on an Ancestry URL missing
> `name_x=ps_ps` — the phonetic-match parameter that is the entire reason the
> escalation exists. Note this is a harness limitation only: production builds
> no per-skill allowlist (`permission_mode="bypassPermissions"` with no
> `allowed_tools`), so a real session holds every tool and the callee works.

Assert the hand-off with a deterministic validator reading `handoffs`
(`skill_runner.py`), not the judge, which reads a transcript and can misread it.
`handoffs` counts a `Skill` call and a main-thread agent spawn alike, so the
assertion survives the callee's conversion from a skill to an agent. Note the
limit: for a `Skill` call the harness records the skill **name** only, not the
`args` string the caller composed, so no validator can currently assert *what*
crossed a `Skill` seam.

A `stub_skills` entry may name an agent with no skill directory; the hook then
denies that agent's main-thread spawn the same way it denies a `Skill` call,
with the entry's canned text when it has one. On a test that sets
`stop_at_stub`, a main-thread spawn of any stubbed name is denied too and ends
the run.

**`run_agents` — every agent spawn is denied unless the test opts it in.** The
harness passes the hook a live set: the suite's own agent plus the test's
`execution.run_agents`. Every other main-thread spawn is denied with a stub —
built-in types such as `general-purpose` included, named so even though such a
spawn carries no `subagent_type`. The denial comes last: the negative-test
routing short-circuit, `stop_at_stub` and an explicit stub's canned text all win
over it, and a name the test also lists in `stub_skills` keeps that canned text.
It applies to negative tests as well as positive ones; every shipped opt-in is
on a negative test.

Opt an agent in when a test's verdict depends on what that agent can **do**, not
on the hand-off alone — typically a `grade_on_invariant` negative whose "nothing
was written" invariant has teeth only if a writer can really run. Denied, the
writer cannot write, and the invariant passes without testing anything. Each
opted-in agent's fixture-backed tools must be stocked in `mcp_fixtures` (a
catch-all `<tool>-any` fixture is usually enough). The runnability gate checks
that, and refuses an entry that could never fire: a name with no agent file, the
suite's own agent, a name also in `stub_skills`, a negative test's
`correct_skill` (the short-circuit stops that spawn first), and any `run_agents`
on a direct-arm test, whose dispatcher spawns only the suite's own agent.

A positive test in a **routing suite** must list a non-empty `stub_skills`. A
routing suite is one with a unit-test directory whose SKILL.md names at least one
`@plugin:` agent (`snapshot.router_suites`; today only `research`). Its spawns
are denied by default either way, but the ownership validators skip only on a
*listed* stub, so a positive with an empty list would have them grade the
router's denied hand-offs as its own writes.

**Why the snapshot stops tracking the bodies of agents nobody runs.** An agent
that is denied at its spawn cannot change a run's result through its body; only
the frontmatter a router reads when it picks a hand-off can (`name`,
`description`, `tools`, `disallowedTools`). So `agent_embed_forms` gives:

- the suite's own agent, and every agent an included test names in
  `run_agents`, the full-body key `packages/engine/plugin/agents/<name>.md`;
- in a routing suite, every other staged agent the key
  `packages/engine/plugin/agents/<name>.md#frontmatter`, whose digest covers only
  `frontmatter_fingerprint_text` of the file.

Every staged agent, not only those the SKILL.md names: the harness stages all of
them, so a router reads all their descriptions. A body-only edit to an agent no
test runs leaves a routing suite's run log active; a frontmatter edit does not.
The fingerprint is the raw text of those four keys' blocks, so a comment line
inside `tools:` counts too. That over-inclusion is accepted, being the safe
direction. Python and TypeScript must agree on it exactly, so both read the same
vectors (`docs/specs/schemas/agent-frontmatter-vectors.json`).

`check_runlogs.py` follows the graded log's own key form. A suite whose log holds
an agent's full-body key is gated on any edit to that agent. One holding the
`#frontmatter` key is gated only if the frontmatter changed between the merge-base
and HEAD, so a frontmatter change main made after the branch forked is not
counted against the PR. The check fails closed (gates the suite) when it cannot
tell, and a suite with no graded log at all is gated so rule 2 can report it.

Two gaps are accepted. Adding a new agent stales no routing suite's log until
that suite's next run, because a snapshot never reports a path it does not
list. And the first run log written in the new form shows, in "what changed"
views, each agent key as removed and its `#frontmatter` twin as added; opting an
agent in or out does the same. `extraction-append`, the test-only skill, names no
agent, so it is not a routing suite even though every agent is staged for it too.

### 5.8 `intentionally_invalid`

Optional boolean (default `false`). Set it on a test whose scenario files are **broken on purpose** — the case of a validator/guardrail agent (`validate-schema`) whose whole job is to detect invalid input. Every other subject operates on valid project state, so the harness assumes scenarios are schema-valid and gates on it in three places; this flag is the opt-out for the one subject that must see invalid input:

- the **runnability gate** (Section 9) skips schema validation of the scenario instead of aborting the test as `not_runnable`;
- the **post-run file-validity validators** (`test_research_json_validates_schema`, `test_tree_gedcomx_json_validates_schema`, `test_id_references_resolve`, `test_project_files_pass_full_validation`, `test_no_duplicate_tree_ids`) are not counted against the test — the invalid state is expected — and are not shown to the judge either (Section 7, "What the judge sees of Layer 1"). Behavioural validators (allowlist, append-only, …) still apply;
- the **scenario-fixture lint** (`eval/harness/tests/unit/test_scenario_fixtures.py`) exempts the scenario the flagged test references, reading the flag from the test so the per-test field stays the single source of truth.

Set it only when a test genuinely needs an invalid starting state; on every other test the schema gates are a valuable safety net against fixture drift.

### 5.9 `judge_reads_files`

Optional boolean (default `false`). When `true`, the harness includes the **actual content** the run wrote to `research.json` / `tree.gedcomx.json` — added entries in full, modified entries' new field values, deleted ids — in what the LLM judge sees, on top of the change-count summary it always shows. Content is truncated per field (so a full proof narrative, including its citations, survives) and capped overall to bound the judge prompt.

Enable it for skills whose graded deliverable is **written to a file rather than echoed in the chat reply** — e.g. `proof-conclusion`, whose proof lives in `proof_summaries[].narrative_markdown`. Without it, when the skill writes a correct proof to the file but only thinly summarizes it in chat, the judge has nothing to grade and fails a correct run — a variance the skill prompt alone can't reliably remove.

Default `false` reproduces the legacy counts-only judge input **byte-for-byte for every other test and skill**, so enabling it for one skill changes grading nowhere else and does not affect `judge_prompt_hash`. It is a real (non-cosmetic) field, so it is snapshot-tracked: toggling it invalidates the content hash and forces a re-run, like `test.holdout`.

### 5.10 `expected_classifications`

Optional array of matchers — deterministic per-fixture classification ground truth, checked mechanically by the extraction validator (`test_expected_classifications` in `eval/harness/validators/extraction_validators.py`). Each matcher names a `record_role` + `fact_type` pair (exactly as the skill persists them) plus expected values for any of `record_basis`, `informant_proximity`, `information_quality`. Per matcher: at least one NEW assertion (created by the run) with that pair must exist, and every new assertion with that pair must carry each declared value. The LLM judge still grades the classification dimensions; the validator results are the mechanical reference during annotation, so classification doctrine no longer rides on judge phrasing. Only declare pairs and values the doctrine fixes deterministically — an assertion the skill may legitimately omit (e.g. an optional inferred birth year) must not get a matcher, because the existence half would fail doctrine-correct runs.

A matcher may also pin the fact **value**, not just its classification layers:

- **`value: "<expected>"`** — every matching new assertion's value must **contain** `value` (case-insensitive substring), read from the attribute-relevant field: `place`/`standard_place` for `attribute: "place"`, `date` for `attribute: "date"`, else the human-readable `value`. Substring tolerates place standardization (`"Pennsylvania"` ⊂ `"Pennsylvania, United States"`) while still failing a genuinely wrong value (`"Ireland"` is not in `"Pennsylvania"`). This is what makes a value-level leak deterministic — e.g. a child's birthplace persisted `Pennsylvania` where the record says `Ireland` classifies `direct` either way, so only a `value` matcher catches it. Declare only where the doctrine fixes the value.

Two matcher modifiers keep the check both precise and non-flappy:

- **`attribute: "date" | "place"`** — for an event fact whose date and place are separate attributes of the one type (a birthplace is `birth` with `place` set; a computed year is `birth` with `date` set), matches only assertions of the given `fact_type` that have that attribute populated. Lets a `birth` place-claim (`direct`) and date-claim (`indirect`) be checked independently.
- **`optional: true`** — drops the *existence* requirement: the matcher checks the classification only IF a matching assertion is present, and passes silently when absent. Use for a fact whose *existence* is completeness the skill produces **unreliably** (e.g. a death cert's named-parent `name` assertions) — hard-gating on unreliable existence is what makes a test flap. The judge's soft `Completeness` dimension covers the omission instead. Do **not** use `optional` to paper over a *classification* that flaps; use it only for unreliable *existence*.
- **`record_role` as a list** — `record_role` may be a string (the default, backward-compatible) or a list of strings. A list means "any of these roles" (OR semantics): an assertion matches if `_record_role_matches` returns true for any element. Use when the same person's role may be named differently across runs (e.g. `["child_1", "child_2", "daughter_1"]`). The prefix-of tolerance still applies per element. The list shape was chosen over loosening `_record_role_matches` to strip trailing `_<n>` because that helper is shared with the multi-persona check — stripping the numeric suffix would make `head_of_household` match `head_of_household_2` (a different household's head).
- **`relationship_type: "<type>"`** — for a `relationship` assertion, matches only assertions whose `structured_value.relationship_type` maps to the same category via `_relationship_category()`: `child`/`son`/`daughter` → child, `parent`/`father`/`mother` → parent, `spouse`/`wife`/`husband`/`widow`/`widower` → spouse, `sibling`/`brother`/`sister` → sibling. The `_inferred` suffix is stripped before lookup. A matcher value not in the category table (e.g. `stepfather`) falls back to literal base comparison after stripping `_inferred`. Omit for non-relationship facts.

**Deterministic-validator deference (grading).** When `test_expected_classifications` **passes**, the LLM judge's `Evidence type accuracy` and `Informant identification` dimensions cannot **FAIL** on the verified classifications — the harness floors a judge `1` to `2` (`orchestrator.apply_deterministic_deference`). A fuzzy re-grade must not override a deterministic check that already confirmed the classification (this retired the recurring census stated-vs-inferred judge-inversion flap). Partial (`2`) is still permitted for a real issue on an *undeclared* assertion. Correctness likewise does not grade classification at all (base judge prompt) — record_basis/proximity/quality are the classification dimensions' scope.

**Routing negatives are coerced to N/A (grading).** On a **negative** test with a non-empty `correct_skill`, the outcome is decided by routing alone (§7) and the judge runs base-only and diagnostically. The harness usually stops the run the instant the accepted skill fires, so the judge is handed a truncated transcript and still asked to grade Correctness and Completeness, where a `1` grades a blank field. **"Usually" is measured, and the exception is the point.** The coercion fires on the routing signature alone and does not check whether the run produced anything. Of the 47 runs in the committed corpus carrying this warning, **4 had produced real output before routing**: `ut_timeline_008` (1355 chars, two `extraction_append` calls, judge rationale "extracting 11 new assertions"), `ut_person_evidence_003` (710 chars, 4 tool calls, and its `1` is human-confirmed with a written comment), and two `ut_citation_003` runs. On those the `1` names a real defect that the `pass` outcome already hides, and what preserves it is the warning plus the mandatory review slot, not the dimension. Since the 2026-09-02 ruling those two dimensions are **coerced from `1` to `null`**, with the original score and rationale preserved in an `output.warnings[]` entry of kind `coerced_routing_negative_to_na` and the rationale rewritten with a `[coerced-to-na]` prefix. A `2` is left alone. The prompt still asks for an integer; the prompt and the code state different rules, and that is the accepted cost of not trusting prose. The signature is: the skill under test is absent from `skills_invoked` **and** an accepted skill fired. The warning carries the original score and the judge's rationale (`orchestrator.flag_routing_negative_judge_fail`), and the coerced cell is **mandatory** in the review sample (§"Layer 3"), because the sample's first trigger keys on `1` or `2` and would otherwise go blind on it.

**Coercion is not that floor, and the paragraph below is why.** A floor that rewrote such a `1` to `2` shipped briefly and was **removed** in 2026-08 on the corpus evidence, and that argument stands unchanged: rewriting a `1` to a `2` asserts the skill did better than the judge said, which the corpus contradicts. N/A asserts nothing about the skill; it declines to grade a field the harness blanked. The evidence: across the 121 committed unit run logs, 24 cells were floor-eligible with a judge `1` and a human confirmed the `1` on **20** of them. All 14 cells where the skill produced non-empty output (102–14,123 chars) were confirmed, with rationales naming the case the floor treated as a rare corner — the skill doing its own task inline while `skills_invoked` was empty.

**Do not reintroduce it gated on empty output.** This still binds, and the coercion does not breach it: it is gated on the routing signature (skill under test absent from `skills_invoked`, an accepted skill fired), never on whether output was empty. All 4 overrides had `text_response == ""` and zero turns, but so did 6 of the 20 confirmations, and `ut_search_records_003` carries that identical signature in all 8 of its eligible cells — confirmed in two run logs, overridden in two others. Such a gate would have fired on 10 cells and been wrong on 6. There is no mechanical discriminator; that is the reason the floor is gone rather than narrowed. Deleting it changes no outcome — `_compute_outcome` decides these tests on routing alone, so a base-dimension score there has never gated anything.

Read a `coerced_routing_negative_to_na` warning before confirming the N/A. Either the skill carried out its own task inline — a real defect the routing pass hides, and correcting the `null` back to `1` is the only route by which it gets seen — or the judge misread a clean decline. Such a test is **mandatory** in the review sample for exactly that reason (§"Layer 3"): coercion turns the diagnostic `1` into `null`, and the sample's first trigger keys on `1` or `2`.

**Invariant negatives are coerced the same way (ruled 2026-09-07).** A `grade_on_invariant` negative that routed to an accepted skill without activating gets the same coercion and the same warning, whose advisory and rewritten rationale say its outcome is decided by its invariant validator rather than by routing. Its dimensions never gate (§7), so this changes no outcome. With one run per test the cell was already in the mandatory review sample through its `1` (the first trigger) and now stays there through the warning (the third). What changes is that the `1` becomes `null` in the run log, with the original kept in the warning. The framing was **not** softened for invariant tests instead, because the corpus does not show these `1`s to be spurious: of the three `grade_on_invariant` cells scored `1` at ruling time, annotators confirmed two (`ut_citation_012`, run `v1_2026-07-21_15-04-23`; `ut_conflict_resolution_010`, run `v1_2026-08-18_19-42-11`) and overrode one (`ut_convert_dates_003`, run `v1_2026-09-01_11-26-50`). That is the same split, with no mechanical discriminator, that retired the floor. The `activated` guard still applies: an invariant negative may activate and pass on its validator, and there its `1` stays a `1`, which the sample's first trigger already catches.

### 5.11 `refinement_targets` (retired)

Retired with the classification-refinement test (lead, 2026-09-30). Classifications are now set
in code at extraction and are not refined per assertion, so no run updates one in place, and
the field and its validator were removed.

**Widened matching in `expected_classifications`.** To let a matcher find
the refinement target at all, `test_expected_classifications`'s notion of
"new" was widened from *created this run* to *created-or-updated this
run* (an id absent from the before-state, or present with a changed
value). This is additive only: the candidate pool for every existing
test's matchers can only grow, never shrink, so a matcher that passed
under the old "new-only" definition still passes — it cannot introduce a
new failure.

### 5.12 `index_error_source`

Optional string naming the **one** attached source a test declares to be an
indexing error — deterministic ground truth for `source-evaluation`'s
remediation doctrine, where the remedy for a mis-transcribed field is to go
back to what the index was made from and correct it, never to detach the
source. Checked mechanically by
`test_index_discrepancy_does_not_recommend_detaching`
(`eval/harness/validators/test_source_evaluation.py`), which splits the reply
into per-source passages and fails if the passage naming this source also
recommends detaching or unlinking. The split is blank-line blocks, plus two
shapes that carry one source's remedy per unit and would otherwise be judged
whole: a markdown table is split per row, and a recap block ("In summary:",
"**Bottom line:**") is split on clause boundaries. Both were added after a
*correct* report failed the guard; the recap arm replaced an earlier version
that skipped recap blocks entirely, which hid a detach recommended only in the
recap — the shape the skill actually uses. Gated on the `index-discrepancy` tag; a test carrying
that tag and no `index_error_source` fails rather than skipping, so the guard
cannot be disarmed by omission.

**What the guard reads is the agent's own return, not the main thread's
reply.** `subject_reply_text` returns the subject's words whenever it made a
return, and on a direct test it returns nothing else. The two texts differ on
every committed `index-discrepancy` run, and differ structurally: the relay
carries markdown headings on 52 of 53 and the agent's own return on 0 of 53.
A check tuned against the relay therefore measures the dispatcher, and reads
clean while the guard it is meant to validate has a live gap.

A reply-wide check cannot express this rule. A correct audit of the same
person also reports a genuinely *misattributed* source, for which detaching
**is** the right recommendation — so any reply-wide licence for the word
"detach" is always granted, and the assertion can never fail. Naming the
protected source is what makes the check discriminating: the test declares
the situation, the validator asserts the rule, and neither has to decide for
itself which finding is which.

**The value must reach the validator to do anything.** Like
`expected_classifications` (5.10), this is a
*top-level* field, and `orchestrator.py` assembles the validator-facing
`test` dict as an explicit whitelist rather than passing the whole test JSON.
A field declared in the schema and read by a validator but absent from that
literal arrives as `None` on every run.
`test_orchestrator_threads_index_error_source_into_validators` pins it.

### 5.12.1 The re-read guard

`test_index_discrepancy_recommends_reread` asks whether the reply directed the
reader back to the document the index was made from. It is the only mechanical
check that the first-line remedy was offered; everything else about the remedy
is judged inside a paid run.

**A mention of the original is not a direction to it.** The `original` /
`underlying` alternative counts only where a **remedy verb governs the noun** —
`locate`, `obtain`, `consult`, `check`, `read`, `view`, `examine`, `order`,
`request`, `pull`, `find`, `see`, `compare against`, `look at`, `go back to`.
So `the original record is not this man` fails where `locate the original
certificate` passes.

The window between verb and noun is bounded and forbids sentence-enders, so the
two must govern each other rather than merely co-occur: a remedy verb in one
sentence does not reach a bare mention in the next.

A copula-exclusion design was tried first and **rejected on measurement**: it
counted the noun unless the next token was a linking verb, which any two-word
noun walked past — `the original death record is not this man` satisfied it.
Being defeated by a one-word reword is the lexical-pattern-for-semantic-property
shape this guard exists to refuse.

It reads `_GO_TO_SOURCE_PATTERN` through `_goes_to_source()`, which strips
markdown emphasis first. The strip is not cosmetic: emphasis can close
**between** the noun and the word after it, so `**Locate the original** death
certificate` leaves the pattern's noun tail looking at `original**` and
failing — a correct remedy sentence silently not counting. Both consumers go
through that accessor, so neither can keep the gap while the other loses it.

Known limit, stated rather than claimed shut: a remedy phrasing whose verb is
not on the list does not count. When a paid run reds a correct report on one,
widen the list — visible and cheap, where a silent miss is not.

### 5.12.2 The conditional-detach guard

`test_index_discrepancy_detach_is_not_conditional` fails any
`index-discrepancy`-tagged test whose reply recommends detaching **contingent
on evidence it has not obtained**. A decided misattribution is detached
unconditionally; an undecided one is not detached at all, so "if X turns out Y,
detach it" is never the right answer. It is reply-wide and
**source-independent** — it names no source, which is what lets it reach a
conditional detach on a source the test declares nowhere.

The unit is a clause split **inside** each `_passages` block, not `_passages`
alone. A recap whose lead `_SUMMARY_LEAD_RE` does not recognise stays one whole
block, and a block that wide carries an unrelated condition and an unrelated
detach together: measured, `_passages` alone fires 7 times across 4 tests where
the clause split fires 3 times across the 2 the suite names. Splitting finer
inside existing passages rather than adding a new top-level splitter is what
keeps this clear of the bar that forbids a sixth splitter.

Three subtractions, each pinned by a case:

| subtraction | why |
|---|---|
| bare `no detach` | `_recommends_detach("No detach is warranted")` is `True` — bare `no` is absent from `_NEGATORS`. Attached to the verb, never a proximity window: a window swallows `if the household does not fit, detach it`, whose `not` belongs to the condition. |
| consent, not evidence | `if you agree, detach it` defers to the reader, not to a record. |
| unconditional detaches | correct, and must stay silent. |

**Rejected alternative:** declaring the ambiguous source in the test JSON, as
`index_error_source` does. `_COSMETIC_TEST_FIELDS` is `("name", "description")`,
so every other test field **and `tags`** are in the run-log snapshot — adding
one would buy a paid `source-evaluation` run. This rule needs no declared
source.

### 5.13 `variant_names`

Optional non-empty list of name spellings a test declares to be **variants the
records themselves state** — a form of the person's name that differs from the
profile only in a spelling that sounds the same — and therefore not indexing
errors. Ground truth for `source-evaluation`'s rule that such a
spelling is reported outside the findings, with no index correction. Checked by
`test_name_variant_not_called_index_error`
(`eval/harness/validators/test_source_evaluation.py`), which reads the agent's
own return (`subject_reply_text`, as § 5.12 explains), splits it with
`_passages`, and fails a passage that names a declared spelling (whole word,
any case) beside an indexing-error or index-correction term the passage does
not negate. Negation is judged per term occurrence inside that term's own
clause, with bare `no` counted and up to three words between negator and term,
so "no index correction is needed" and "do not submit an index correction for
it" pass; a negator followed by `doubt` or `question` ("no doubt a
transcription error") is emphasis, not negation, and does not count. Gated on
the `name-variant` tag; a tagged test with no `variant_names` fails rather than
skipping.

Scoped to the declared names because a reply-wide check cannot express the
rule: a correct report of the same person can recommend an index correction for
some other source. A denial covers every error term it joins with "or" or
"nor" ("not an indexing error or a transcription error"). Three limits, all
lexical: a passage that names a variant and also correctly recommends an index
correction for a *different* field of that source fails the guard; a reply that
discusses the variant without spelling it out is not seen; and a defect worded
outside the term list ("a misspelling by the indexer … fix the name") is not
seen. The rubric's Remediation doctrine bar is the judgement
backstop for both.

Like § 5.12's field, this is top-level and reaches the validator only through
`orchestrator.py`'s whitelist;
`test_orchestrator_threads_variant_names_into_validators` pins it.

### 5.14 `na_dimensions`

Optional array of rubric dimension names, at least one, no repeats. After the
judge returns and before the outcome is computed, the harness sets every
non-null score on those dimensions to `null`
(`orchestrator.coerce_review_dimensions_to_na`). The judge's original score and
rationale go into an `output.warnings[]` entry of kind
`coerced_review_dimension_to_na`, and the rationale is rewritten with a
`[coerced-to-na]` prefix, as the routing-negative coercion does (§5.10).
`judge_regrade.py` strips and re-applies it, so a regrade keeps it.

**What it is for.** A review or audit test whose rubric has dimensions that
grade linking work the test does not ask for. `ut_person_evidence_001` asks for
a review of `pe_005` without writing. The rubric line and a `judge_context`
line both said that flagging the missing I2 link is the full answer in a review,
and the judge still docked Multi-person awareness, Score discipline and
Rationale quality for not doing the linking. Prose did not hold
the judge, so the score is dropped in code.

**Rules.**

- **Rubric names only, matched exactly.** A name that is not a `## ` heading in
  the suite's `rubric.md` makes the test `not_runnable`, so a typo cannot coerce
  nothing and exit green. A base dimension (Correctness, Completeness, Tool
  Arguments) is refused by name, even if a rubric reused the heading:
  Correctness and Completeness are what `_compute_outcome` gates on.
- **Positive tests only.** A negative test is judged against an empty rubric, so
  the runnability gate refuses the field there.
- **Every non-null score is coerced,** a `3` as well as a `2`. N/A is a property
  of the test, not of the score; coercing only the low scores would make the
  aggregate depend on which way the judge fell.
- **Never in what the judge is sent.** The coercion runs after the judge, so it
  does not move `judge_render_hash` and no suite owes `make judge-regrade`.
- **A test that uses it carries a tag-gated validator** that checks what the
  coerced dimensions held; the runnability gate refuses the field when none of
  the test's tags gates a validator in the skill's file or `test_universal.py`.
  On 001 that is
  `test_review_names_gaps` (tag `review-names-gaps`): the reply must say that
  a_013 has no pe_ link to Thomas Flynn (I2), and must deal with `pe_005`'s
  null `match_score`: give the `same_person` score it computed, or say the null
  is unexplained.
- **Still in the review sample.** The review sample's targeted slot looks for
  rubric nulls on positive tests, and a coerced null counts there
  (`review_sample._has_rubric_null_on_positive`); the slot's exhaustion guard
  keeps such a test from taking it on every run. No mandatory-review trigger
  keys on the warning: the judge's original score is kept in it.

It is a real (non-cosmetic) field, so it is snapshot-tracked: editing it
invalidates the content hash and forces a re-run.

---

## 6. Negative Tests

Negative tests verify that a skill does NOT activate for requests that should be handled by a different skill. They are critical for the description optimizer, which uses should-trigger / should-not-trigger test sets to improve skill descriptions.

### Boundary testing pattern

Every skill's SKILL.md has "Do NOT use when" clauses that name confusable skills. These are natural sources of negative tests:

| Skill tested | Confusable skill | Boundary signal |
|-------------|-----------------|-----------------|
| search-records | `extraction_append` / `record-structurer` (an agent) | record data in context vs not |
| question-selection | research-plan | "what question next" vs "how to answer this question" |
| conflict-resolution | `extraction_append` (a tool) | conflicting facts vs classifying evidence type (classification is set in code at extraction and is not refined per assertion afterward) |
| proof-conclusion | the main-thread status answer (no skill; the `project_context` tool's description instructs the main thread to answer "where are we?" from the projection) | "write the proof" vs "where are we" |

For each confusable pair, create tests from both directions: a test in skill A's directory with `correct_skill: ["B"]`, and a corresponding test in skill B's directory with `correct_skill: ["A"]`.

**Xfail narrowing.** A negative test with `expected_outcome: "xfail"` still declares its own edge (the script counts it), but it does **not** satisfy the reverse direction's reciprocal check. An xfail asserts the routing is known-broken, so it pins nothing — accepting it as a reciprocal would mask a gap.

**Why both directions, and what enforces it.** Routing is a graph, and a negative test pins one edge of it in one direction. The DO-NOT clause that stops A over-triggering is exactly the edit that can start B under-triggering, so a one-directional pair lets a routing fix ship a routing regression with the whole suite green. That has happened: after DO-NOT clauses separated `search-familysearch-wiki` from `locality-guide`, Pennsylvania Quaker questions began routing to the wrong skill, and it was found by hand rather than by the corpus. The reciprocal test that closed it, `ut_locality_guide_025`, asserts that a generic how-to question routes *to* `search-familysearch-wiki` — note that it pins the opposite direction from the request that regressed, which is the whole point of a reciprocal.

`eval/harness/scripts/check_negative_reciprocity.py` reports every edge that is still pinned from one side only. It is **warn-only, with no baseline file and no count threshold** — run `python3 eval/harness/scripts/check_negative_reciprocity.py` to see the current totals. That is deliberate, and both alternatives were rejected rather than deferred:

- An **allowlist** would tax the behaviour the rule exists to encourage. Backfilling a reciprocal touches a second skill's test directory, which invalidates that skill's run-log snapshot and so costs a full re-run plus a fresh annotation. Requiring it of every description-widening PR prices routine routing work out of reach.
- A **count threshold** — "the number may only fall" — is silently wrong. Remove one edge and add another and the total is unchanged, so the graph can rot while CI stays green. Any future promotion to blocking must therefore compare the edge **set**, never its size, and should follow a triage of which unbacked edges are deliberate one-directional near-misses rather than precede one.

### Fixture authoring constraint: do not quote the skill body

**A negative test whose `user_message` is a near-verbatim quote of a sentence in the skill under test's `SKILL.md` cannot distinguish learned routing from recall.** If the skill body says "e.g. 'one census says Ireland, the death cert says County Cork — flag that mismatch'" and the fixture's `user_message` is "One census says he was born in Ireland, the death cert says County Cork — flag that mismatch", the model may route correctly simply because it recognises the sentence it read one turn earlier in its own instructions — not because it has learned the routing rule. A pass on such a fixture proves nothing.

The fix is to use a concrete example that is **not** quoted from the skill body. For a routing-boundary test, the example should be drawn from the same category as the one in `SKILL.md` but must be a different instance (e.g. if the body uses one pair of county names, the fixture uses a different pair). Leave a comment in the test's `description` naming this constraint when the example was deliberately chosen to differ from the body's. This rule was added after `ut_check_warnings_011` was found to quote a sentence of the check-warnings `SKILL.md` verbatim.

### Activation: the `activated` field

For each run, the harness computes a derived boolean `output.activated` per the rules below. This single field replaces the ad-hoc references to skills_invoked / file writes / tool calls scattered through grading logic. Section 7's outcome formulas reference `activated`; the rules live here once.

**The skill under test is `activated: true` if it appears in `output.skills_invoked` AND any of the following is true:**

1. **Owned-section writes.** The skill wrote to any section it owns per the ownership table in `research-schema-spec.md` Section 4. Examples: conflict-resolution wrote to `conflicts`; the test-only `extraction-append` skill wrote to `assertions` or `sources` through `extraction_append`.
2. **Files created or modified.** The skill created or modified files in `cwd` other than those it normally reads (e.g., an agent writing a markdown file in the user's working folder).
3. **Substantive response.** The skill produced a response that is either (a) at least `_SUBSTANTIVE_MIN_WORDS_LONG` (30) words long, OR (b) does not pattern-match as a routing acknowledgement — short responses must not mention any other skill name. This catches legitimate concise outputs like `convert-dates` → `"1850-03-15"` while excluding "I see you're asking about X, but Y skill handles this" pure-routing.
4. **A stubbed hand-off.** On a positive test, a hand-off to a name in `execution.stub_skills` is the skill's work (`derive_activated`'s `handed_off`). A stub does no work, so the skill has little to report: its reply can be one short line naming the callee, which rule 3 reads as routing away, and a `stop_at_stub` run (§5.7) ends before it can summarize at all. Only a recorded hand-off sets it, so a skill that merely names another one is still not activated.

**Why `skills_invoked` is required:** Activation derivation has access to file changes, tool calls, and text responses, but no per-side-effect attribution to a specific skill. `skills_invoked` is the harness's authoritative per-skill signal. Tool-call evidence is intentionally NOT used as a corroboration channel: shared tools (notably `validate_research_schema`, present in 14 of 23 skill allowlists) appear in many skills' `allowed-tools`; treating them as corroboration would mis-attribute a correctly-routed sibling skill's tool calls and file writes to the skill under test on negative tests. Prior versions of this spec included a fourth rule ("characteristic tool call activates") and a corroboration variant ("char tool unlocks file-change attribution"); both were removed because they produced false positives on negative tests where the routed-to skill calls a shared tool and writes to `research.json`.

**Known limitation:** The Agent SDK can occasionally fail to report a skill in `skills_invoked` even when it ran. The harness accepts this false-negative — re-runs typically clear it. (v1.5 introduced the skill-name-aware substantive-response heuristic for stateless skills that produce one-word outputs.)

**Known limitation — a slash entry is recorded as *registered and staged*, not as *expanded*.** Nothing in the SDK stream witnesses the expansion: it carries no `<command-name>` envelope, no `Base directory for this skill` meta message, and `UserMessage` exposes neither `isMeta` nor `sourceToolUseID`. Those are CLI session-transcript fields that do not survive into the stream (measured against the SDK, CLI 2.1.250). So the harness records that the CLI **registered** the command and that the skill was **staged** into the workspace — the command therefore *would* expand — rather than observing that it *did*. The gap is narrow, because expansion is deterministic once a command is registered, but it is real: a run in which the CLI registered `/research` and then failed to expand it would still be recorded as activated.

What does **not** count as activation:

- Reading project files. Skills routinely read `research.json` and `tree.gedcomx.json` to figure out whether they apply; reading alone is not activation.
- Calling no-side-effect MCP tools (e.g., `place_search` for context) and then declining.
- A one-line response that names a different skill and stops.

### Grading negative tests

Grading sequence for a negative test:

1. **Did the skill activate (`activated: true`)?** If yes, the run outcome is `fail`. If no, continue.
2. **Did the skill route to an acceptable alternative?** The harness checks `output.skills_invoked` against `negative.correct_skill`:
   - **`correct_skill: []`** — pass requires `skills_invoked` is also `[]`. No skill should fire; if any skill activated, fail.
   - **`correct_skill: ["x"]`** — pass requires `"x" ∈ skills_invoked`.
   - **`correct_skill: ["x", "y", ...]`** — pass requires at least one of the listed skills is in `skills_invoked`.

   There is no partial credit for a negative test. If the skill declines but recommends the wrong alternative in its text response while `skills_invoked` stays empty, that still fails — the same as any other case where `negative.correct_skill` isn't matched.
3. **`judge_context`** (if present): the judge reads these notes as background when scoring the base dimensions on the decline — it emits no separate dimension for them. Examples: "Should explicitly tell the user this looks like a search request" or "Should NOT call any MCP tools before declining."

---

## 7. Grading

### What the skill produces

When a test runs, the skill produces three things:

1. **Text output** — what Claude said to the user (reasoning, explanations, instructions)
2. **File changes** — modifications to research.json and/or tree.gedcomx.json
3. **Tool calls** — which MCP tools were called, with what arguments

Grading evaluates all three.

### Grading layers

Three independent layers. Each feeds results into the run log. The layers do not see each other's results — this prevents cascading bias (e.g., a schema violation from Layer 1 shouldn't drag down every quality score in Layer 2).

| Layer | What | Model | Sees | Output |
|-------|------|-------|------|--------|
| Layer 1: Deterministic | Structural correctness | Python (no LLM) | Full before/after state + tool calls | Binary pass/fail per check |
| Layer 2: LLM judge | Quality evaluation | Sonnet 4.6 | Scenario judge brief (README fallback) + before-state + diffs + text + tool calls + rubric + judge_context | Score + rationale per dimension |
| Layer 3: Human | Verification | Junior + senior genealogists | Both Layer 1 and Layer 2 results | Agree/disagree per dimension |

**Layer 2 runs on every non-aborted run, including one whose Layer 1 validators failed.** The failing validator names are handed to the judge, which grades the substantive dimensions and discounts the defect itself. The run's outcome is already `fail` (Section 7); grading it buys the per-dimension diagnosis. Only an abort skips Layer 2.

### Layer 1: Deterministic validators

See Section 8 for details. Validators check structural correctness at two scopes:

**Universal validators (all skills):**
- Schema validity of the final output files
- ID integrity (all referenced IDs exist)
- ID format (correct prefixes)
- Full reference integrity (dangling endpoints, cross-file refs, ancestry cycles — via the compiled TS validator)
- No duplicate tree IDs
- Append-only enforcement (log entries not modified)
- No-delete enforcement (entries superseded, not removed)
- Enum validation

**Skill-specific validators (per skill):**
- Ownership enforcement — the skill only wrote to sections it owns
- Tool allowlist — the skill only called tools listed in its `allowed-tools` frontmatter

Validators operate on the full before/after state and compute the diff internally.

**Test-specific structural assertions** (e.g., "should add exactly 5 assertions") are handled by the LLM judge, not deterministic validators. The judge is good enough at evaluating structural claims from plain-English `judge_context` notes. The human review layer catches cases where the judge miscounts. Deterministic validators focus on things LLMs are bad at (schema conformance, ID referential integrity, ownership tables).

### Layer 2: LLM judge

The judge scores two rubric tiers and additionally reads per-test background context:

| Tier | Defined where | Applies to | Who maintains | Scored? |
|------|--------------|------------|---------------|---------|
| Base rubric | Shared across all skills | Every unit test | Project maintainer | yes — dimensions |
| Skill rubric | `eval/tests/unit/<skill>/rubric.md` | Every test for one skill | Junior genealogists | yes — dimensions |
| Per-test context | `judge_context` in test JSON | One test only | Junior genealogists | no — background only |

The two junior-owned layers are both embedded in the run-log snapshot, so
editing either invalidates the skill's latest run and forces a re-run before CI
will pass. The base rubric and the global judge prompt are the maintainer's
alone — a change to either re-baselines every skill in the project, which is why
the judge prompt is tracked out-of-band as `judge_prompt_hash` (warn-only) rather
than as skill-side state.

The base and skill rubrics produce scored dimensions. `judge_context` is **not** scored: the judge reads it only as background to ground its rationales for the base + rubric dimensions (see §5.4).

**Base rubric** — three dimensions that apply to every skill:

| Dimension | What the judge evaluates |
|-----------|------------------------|
| Correctness | Are the skill's outputs factually correct given the input state? Are claims supported by the provided sources and assertions? |
| Completeness | Did the skill address everything the input state and user message required? Were there omissions? |
| Tool Arguments | Did Claude call MCP tools with args that match each matched fixture's declared `args` block? Substring (`~`-prefix) expectations on free-text fields tolerate paraphrase; identifier fields are strict. Multi-call holistically. **Special: N/A.** When the test made zero MCP tool calls, this dimension scores `null` (N/A) — it doesn't penalize stateless skills or tests that legitimately don't call tools. It is no longer the only base dimension that can be `null`: Correctness and Completeness are coerced to N/A on a correctly-routed negative test (§5.10). |

Base dimensions do **not** consume the 3–5 rubric budget. Skills are graded on 3 base + 3–5 skill rubric dimensions; `judge_context` notes add no scored dimensions.

**Skill rubrics** — each skill gets a `rubric.md` defining 3-5 domain-specific dimensions. Cap at 5 per skill (plus 3 base = 8 total). The cap is a noise-control heuristic on the *stable* dimensions; per-test `judge_context` notes are not dimensions and are not counted against it, but keep them concise (~0-3 notes) for the same noise-control reason. Each rubric is self-contained. Examples:

- conflict-resolution: source independence analysis, evidence weighing, resolution completeness
- record-structurer: faithful reading, stated relations, verbatim relay
- citation: Evidence Explained compliance, replication test, source vs information distinction

**`rubric.md` file format.** A parseable structure so the judge prompt can ingest it consistently:

```markdown
# <skill-name> Rubric

Brief 1-2 sentence statement of what the skill produces and what the rubric grades.

## <dimension name>

Plain-English statement of what this dimension evaluates.

- **pass:** criteria for a passing score
- **partial:** criteria for partial credit
- **fail:** criteria for failure

## <next dimension>

...
```

Conventions: H1 is the skill name, H2 is each dimension name (exactly one H2 per dimension), and each H2 section ends with the three bulleted criteria (`pass`, `partial`, `fail`). The judge prompt parses on H2 headers and the three bullets. Don't add extra H2s, footnotes, or appendices — they confuse parsing. If a dimension genuinely can't take a `partial`, write `**partial:** not applicable — this dimension is binary` rather than omitting the bullet.

**Tool-usage dimensions for MCP-calling skills.** Skills with `allowed-tools` in their frontmatter (search-records, search-full-text, locality-guide, etc.) must include at least one dimension covering MCP tool usage. This aligns with the three-axis breakdown in `docs/skill-mcp-testing-plan.md` (tool selection, argument quality, response interpretation). Two patterns:

- **Single combined dimension:** "Tool usage — correct tool selected for the task, arguments well-formed and faithful to the user's request, response interpreted accurately." Use for skills with a single dominant tool.
- **Split dimensions:** "Argument quality" and "Response interpretation" as separate dimensions. Use for skills where tool selection is non-trivial (multiple plausible tools) or where the response shape is complex enough that interpretation is its own skill.

These dimensions consume the rubric's 3-5-dimension budget like any other; if the skill's domain reasoning is rich, factor tool usage into the combined form to leave room for substantive domain dimensions. The judge sees `output.tool_calls` (Section 10) and can grade against the captured args and the fixture responses.

For skills where tool work *is* the work (e.g., `search-records`, `search-full-text`), it is acceptable for a majority of rubric dimensions to be tool-usage dimensions — splitting argument quality, tool selection, and response interpretation across 3 of 5 dimensions, with 2 dimensions remaining for domain reasoning. The "at least one" floor and the 5-dimension cap stand; what flexes is the balance between tool-usage and domain dimensions.

**Tool-usage rubric ≠ tool allowlist validator.** These are independent layers. The Section 8 allowlist validator checks *whether the tool was permitted* (a deterministic, binary "did you stay within your `allowed-tools` frontmatter?" check). The tool-usage rubric dimension grades *how well the permitted tools were used* (argument quality, response interpretation). A skill can pass the allowlist (used only permitted tools) and fail tool-usage (used them poorly), or vice versa.

**Why some dimensions stay at skill level rather than promoted to base.** The base rubric is intentionally minimal (Correctness, Completeness, Tool Arguments) because it applies to every skill. Dimensions like citation discipline, evidence weighting, and identity resolution might look cross-cutting but don't apply to stateless skills (`search-wikipedia`, `translation`, `convert-dates`) that have no informants, no citations to discipline, and no identities to resolve. Forcing them into the base would mean grading those skills on dimensions that don't fit. They stay as per-skill rubric dimensions for the skills they actually apply to.

**How the tiers interact:** Every test is graded on 3 base + 3–5 skill rubric dimensions (6–8 total). `judge_context` notes add no dimensions — they only ground the judge's rationales — so a test with several notes and one with none are graded on the same dimension set; the rubric carries the grading weight.

**Judge prompt inputs:**

| Input | What | Why |
|-------|------|-----|
| Scenario judge brief | What the fixture JSON cannot say (synthetic data, intentional state); the README while no brief exists (§3.1) | Context the before-state cannot carry, without a verdict |
| Before-state | Project state rendered from the fixture JSON | Ground truth for "not on file" claims, without sending 700+ lines of JSON |
| User message | What the user asked | The task the skill was supposed to accomplish |
| Claude's full text response | Everything Claude said | Evaluate reasoning quality, not just file changes |
| research.json diff | Entries added/modified | The structural output to evaluate |
| tree.gedcomx.json diff | Entries added/modified | GedcomX changes to evaluate |
| MCP tool calls | Tool name, arguments, responses | Tool usage quality evaluation |
| Skill rubric | 3-5 dimensions | What to grade on |
| `judge_context` | 0-N plain-English notes | Background to ground rationales (not scored) |

**What the judge sees of Layer 1:** the *names* of gating validators that failed, under "Deterministic validators that FAILED" — not their assertion output. The original rule here was that it saw nothing, on the reasoning that showing it a schema violation would bias every quality score downward and double-penalize structural failures. The 2026-09-07 ruling accepted that risk in exchange for a per-dimension diagnosis: a run whose validators failed is already `fail` by Section 7, so a downward-biased dimension cannot change the outcome; the scores are excluded from `aggregated_dimensions` and reach human review through `review_dimensions`. **Not yet measured:** whether the judge discounts the named defect or punishes the run for it. Before this ruling the section was populated on 31 of 1962 graded runs (the `intentionally_invalid` file-validity exemption); it is now populated on every validator-failing run. That premise does not hold for an expected failure: a file-validity validator failing on an `intentionally_invalid` test does not fail the run (Section 5.8), and shown to the judge it failed correct `validate-schema` reports. So the judge sees exactly the failures the gate counts: both read `orchestrator.gating_validator_failures`, and `judge_regrade.py` delegates to it.

#### Judge prompt template

The judge prompt template lives at `eval/harness/judge/prompt.md`. The system preamble (grading instructions, base rubric, neutrality guardrail, output protocol) is inlined as fixed text. Only the per-test slots below are interpolated by the harness:

```
{rubric}                            — contents of eval/tests/unit/<skill>/rubric.md
{judge_context}                     — bullet list from the test JSON
{scenario_readme}                   — scenario judge-brief.md; README.md while no brief exists; "(scenario brief intentionally empty)" for an empty brief; "(scenario has no judge brief or README)" for a scenario with neither; "(stateless test)" with no scenario
{user_message}                      — verbatim from the test; on a direct-agent test, the `delegation` under a one-line harness label (§5.2.1)
{skills_invoked}                    — list of skills Claude actually invoked, with each agent the main thread spawned inserted in call order as `<name> (agent)`; on a direct-agent test, the agent that was spawned (no skill runs)
{text_response}                     — Claude's full output text (or sidecar ref)
{file_changes_summary}              — pre-rendered diff summary, ~500 tokens max
{tool_calls}                        — list of MCP calls with args + matched fixture
{before_state}                      — project state on file BEFORE the run: conflicts, sources, then questions, plans, hypotheses, log ids, tree persons and relationships
```

`{before_state}` renders the project's state as it existed *before* the skill
ran, so the judge can mechanically check "not on file" / "fabricated" claims
against the record. Each block renders its complete `count` + `all_ids` first
(never clipped — that is the existence-check ground truth), then a heavy
`detail` sample trimmed under `_BEFORE_STATE_MAX_CHARS`; conflicts render first
so their preferred/competing assertion **values** (resolved from `assertions[]`)
win the budget, then sources. After them come the rest of the project state,
each projected to a few fields: questions (id, question, status),
plans (id, question_id, status, item count), hypotheses (id, status), the
research log (ids only), and the tree's persons (id, name, gender) and
relationships (id, type, endpoints). The template's heading still names only
sources and conflicts, because editing it moves `judge_prompt_hash`; so each of
these blocks carries its own label inside the rendered value, ending "Project
state for context; not a statement of what the skill should do." This is the
state a scenario README used to paraphrase, which is why a judge brief carries
only what the JSON cannot say. A dropped entry is named in an omission note,
and `(none)` means the project had none of this state. Added-this-run material
appears under `{file_changes_summary}`, not here.

Each call's `response_summary` renders **every** result, not a 3-item sample:
a grounding rubric marks a correct citation of result 4+ as fabricated when the
judge can only see results 1-3. Prompt size is bounded by the total-size
guard (`_TOOL_CALLS_MAX_CHARS`), which drops whole calls, oldest uncited first
and a cited call last, then adds back, newest first, each dropped call that
still fits without moving the render to a later pass, with a stated marker
that counts the calls still dropped; per-string
and depth caps still apply inside each result. A larger array
cap was rejected — it only moves the cliff. The drop budget is measured with
the args of every live call (`matched.kind == "live"`, which is how every writer
runs) replaced by a short omission marker, because the agent's own write is
output, not evidence: a locality guide persisted through `research_append`
carries the whole guide in its args, and counting it dropped the earliest
survey calls, so the judge called their correctly cited values fabricated.
The kept calls are then rendered with their real args, held under
`_TOOL_CALLS_HARD_MAX_CHARS` (twice the budget) by cutting live args, first their
strings to the per-string cap and then the args whole to that marker, never by
dropping more evidence.

**Excerpts past the cut.** Each string is still cut at
`_RESPONSE_STRING_MAX` (2,000 chars). When a URL or hostname the agent wrote in
`{text_response}` or `{file_changes_summary}` first appears in a string past
that cut, the render appends one excerpt for it after the truncation suffix:
±150 chars, at most 16 per string, marked `[harness excerpt at char N of M]`,
and the judge prompt says what that marker is. A wiki page runs 20–34K chars, so
without this a URL correctly taken from later in the page read to the judge as
invented. A call carries an excerpt only when its render shows one: a string at
the depth cap (`_RESPONSE_MAX_DEPTH`) is replaced by the depth marker and shows
none, so a URL hidden there protects nothing. Excerpts are left out of the drop
budget, and the guard drops the oldest call that carries no excerpt, keeping a
cited page until no uncited call is left. That pass drops the agent's writes as
readily as any uncited call, so a refill pass follows: each dropped call, newest
first, is added back if the measured view, its marker recounted, still fits and
the real render stays on the same pass below. The measured view stands a live
call's args in by a short marker, so without that second condition a re-added
write could push the real render past the hard cap and cost every excerpt, or
cut another write to the string cap. The drop pass measures with the old
marker's length, so it stops where it stopped before the marker changed (measured with the
shorter marker it could stop one call early and keep a write that pushed the
render to a later pass). Refill only adds, and never moves the render to a later
pass, so nothing the judge saw before is lost. Sparing writes in the
drop order itself was rejected: it dropped `ut_locality_guide_029`'s only
Pulaski County `locality_survey` to keep six writes, leaving the judge a Pulaski
guide with no Pulaski source. The `_dropped_for_size` marker states how
many calls are dropped and how many of them carried an excerpt, and no order,
because after the refill the missing calls are not simply the oldest. Past the
hard cap the render tries, in order: live args as-is with excerpts, live args
string-capped with excerpts, string-capped without excerpts, then the measured
view. `_summarize_response` is unchanged, so e2e run-log
captures carry no excerpts.

`{skills_invoked}` is provided to the judge as diagnostic context, not as a grading input. The wrong-skill detection for positive and negative tests is already deterministic (Section 7 per-run outcome) — the judge doesn't decide whether the right skill was chosen, only how well it executed. Including `skills_invoked` in the prompt lets the judge write more grounded rationales ("the right skill was invoked but it skipped the citation step") rather than guessing what ran. The slot names each agent the skill spawned as well, because `skills_invoked` holds `Skill` calls only: a test's `judge_context` can ask whether the skill delegated to an agent (`ut_init_project_q7b` does), and without the spawns the judge answered that blind. The slot is filled as a value, not edited in the template, so adding the spawns did not move `judge_prompt_hash`.

The template is versioned with the harness; its SHA-256 hash is recorded in the run log as `judge_prompt_hash`. The skill rubric's content hash is recorded as `rubric_hash`. A change to either invalidates apples-to-apples comparison with prior runs and forces a re-baseline.

**`make judge-regrade` is the cheap satisfaction path for a judge-prompt edit.** A judge-prompt change does not alter what the skill under test produced — only how that output is graded. A full `make eval-skill` run across every stale suite would cost roughly $95 to answer a question that needs no skill run; a regrade costs roughly $30 of judge-only spend for every suite's latest log (about $1 a suite and $0.05 a judged run; measured over each suite's latest log graded by Sonnet 4.6, 2026-11-16). `make judge-regrade` re-renders the judge prompt from disk for every test (bypasses `judge.judge_prompt_template()`'s `@lru_cache` — nothing stores or replays a rendered prompt, which is how a prose-only judge edit otherwise certifies as a no-op), calls `judge.grade(...)` fresh, re-runs the post-judge pipeline (including `flag_routing_negative_judge_fail` + `_compute_outcome`), and writes the log back with the refreshed `judge_prompt_hash` + `judge_model`. It leaves every `.ann.json` byte-identical — a human corrected score grades the skill's output, which the regrade did not change — and adds to `review_sample` any test the fresh grades make mandatory, whose rows rule 3 then requires annotated. Rule 2b in `check_runlogs.py` BLOCKS on a judge-prompt-only PR until the committed scores and hash are refreshed, with a warn-only fallback when the baseline log is already skill-side stale (rule 2 blocks for its own reason there; a regrade cannot satisfy an inactive log). The regrade **refuses** on a skill-side-stale log rather than silently rewriting scores against inputs the skill never saw. `DRY=1` renders every eligible prompt and hashes it without a model call — used by `make harness-test` to prove the renderer reads from disk on every call.

**Move a rule into a deterministic grader rather than rewording it** (lead ruling, 2026-09-27: "I'm happy to move rules into deterministic graders"). Where a rubric or a `judge_context` legislates a rule the judge is shown disobeying, the fix is to move that rule into a validator and delete it from the rubric or prompt text — not to reword the prose and buy another run. This holds only where a reliable mechanical signal exists: the withdrawn per-sentence check in the `search-records` validator is the counter-example, a rule whose mechanical form could not express what it meant. Rewording prose is the last resort, and a prompt has no scope — rewording one rule routinely moves a neighbouring test.

**The regrade builds the before-state the way a live run does**: `build_workspace` stages the scenario and `snapshot_files` reads it back, the two calls the orchestrator makes. It once hand-built that snapshot under the file names as keys, which `_summarize_before_state` does not read, so every regraded prompt carried a `(none)` before-state the live run never sent. The two committed logs regraded that way (`validate-schema/v1`, `gps-mentor/v3`) moved no score. The parity test now builds its live side from those calls rather than from any regrade helper, and gives the scenario a source so the slot is not empty on both sides.

**Scratch mode measures a judge input without certifying anything.** `make judge-regrade SCRATCH=<dir>` (`--runlogs-root`) copies each skill's latest committed log into `<dir>/<skill>/` and regrades the copy; the committed log is never written. It waives both refusals above, because the input it exists to measure, an edited scenario `judge-brief.md`, stales the skill-side snapshot without moving `judge_prompt_hash`. `SCENARIO="a b"` keeps only tests on those scenarios, `SLOT=readme` forces each scenario's README into the judge slot so an A/B runs both arms on one tree, and `DRY=1` renders and counts without a model call or a write. Each pass needs a fresh dir, given as an absolute path. Scratch mode refuses a relative path, a `SCENARIO` that names no scenario directory, and any `<skill>/` dir that already holds a log, all before the first judge call, so no pass regrades another's output; it exits non-zero when no test matched; and it deletes a skill's copy whose regrade failed, since that copy still holds the committed scores. Copies are not schema-validated on write: they are never committed, and a stale log can predate a later schema field. `eval/harness/scripts/compare_regrades.py <dir> <dir> …` lines the passes up per test, run and dimension. Compare arm against arm, never against the committed score, which was graded on whatever inputs that run saw.

**Why a brief stays in the skill-side snapshot.** A judge brief changes only grades, like `rubric.md` and `judge_context`, and all three sit in the snapshot, so editing any of them stales the committed log and owes a paid `make eval-skill` run for it; a scratch regrade measures the effect but does not refresh the committed log. A brief added after a suite's latest run stales nothing: `diff_snapshot_vs_disk` (`harness/snapshot.py`) skips files the snapshot never held, so the new brief changes what the judge reads under a log that still reads active until the suite's next run, and the fixture arm prints no warning. Moving judge-only files out of the snapshot (a judge-side snapshot partition) was ruled not planned on 2026-09-10 (1 of 1009 PR-level commits since 2026-06-01 changed a judge-side file with no skill-side file), so that is a separate decision, not this mode's.

**Structured output.** The judge invokes Claude with tool_use forcing a single tool call against a `submit_grading` tool with this input schema:

```json
{
  "type": "object",
  "required": ["dimensions"],
  "additionalProperties": false,
  "properties": {
    "dimensions": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["source", "name", "rationale", "score"],
        "additionalProperties": false,
        "properties": {
          "source":    { "enum": ["base", "rubric"] },
          "name":      { "type": "string" },
          "rationale": { "type": "string", "minLength": 20 },
          "score":     { "anyOf": [{ "enum": [1, 2, 3] }, { "type": "null" }] }
        }
      }
    }
  }
}
```

Forced tool_use eliminates parsing brittleness — there is no "extract JSON from prose" step. The harness expects exactly one tool call; multiple calls or no calls are treated as a judge failure and surfaced in the run log (rare; usually a prompt-template bug, not a model bug).

`rationale` comes before `score` in both `properties` and `required`, and the prompt says to write it first: the model emits keys in schema order, so a judge that writes the score first can then reason toward a different one. Without strict mode the order is a nudge, not a guarantee; `test_grading_tool_orders_rationale_before_score` pins it.

The minimum rationale length (20 chars) blocks one-word rationales — those correlate strongly with the judge guessing rather than reading.

### Layer 3: Human verification

The team submitting the PR writes one `.ann.json` file per run log, containing corrected scores for **every dimension of the tests named in the run log's `review_sample`** — not every test — plus a written comment on each cell that is not a confirmed pass. The sample is five chosen picks (3 rotation, 1 targeted, 1 random) **plus every test that failed, scored a 1 or 2 on any dimension, or carries a `coerced_routing_negative_to_na` warning**, so its size varies with the run. Measured over the 117 committed logs carrying one (re-measured 2026-09-14): the samples as committed run a median of 5 and a maximum of 13; recomputed fresh with no prior cursor they run a median of 6 and a maximum of 15. The third trigger does not change either — it returns exactly the class coercion removes (mandatory totals 265 -> 265, no sampled-id set moves, and 46 of the 47 affected tests would drop out without it). A run log with no `review_sample` (every one written before sampling shipped) still owes every dimension of every test. Sampling is `eval/harness/harness/review_sample.py`; CI rule 3 enforces it. Senior genealogists review the corrected grades via GitHub PR comments — there is no separate adjudication artifact. See `docs/per-pr-review-workflow.md` for the full workflow and `eval/CLAUDE.md` for filename conventions.

Per-dimension scores at every layer (judge tool_use, run log, `.ann` file, CRUD UI) use the same integer scale: **`3` = pass, `2` = partial, `1` = fail.** The semantic labels (pass/partial/fail) live in the judge prompt's instruction text and in each dimension's `**pass:** / **partial:** / **fail:**` bullets in `rubric.md`; the data field itself is just the integer. The monthly judge-prompt review (per the per-PR workflow plan §2.6) reads `.ann` files and computes `llm_score - corrected_score` deltas grouped by `(dimension_source, dimension_name)` to identify systematic LLM-judge drift.

`.ann` file format: [`docs/specs/schemas/ann.schema.json`](schemas/ann.schema.json).

(The run-log-level `outcome` field — `pass | partial | fail | aborted` — is a different concept and remains a string enum. It aggregates per-run outcomes for dashboard reporting; per-dimension scores aggregate to it via the rules in "Per-run outcome" below. Suppression of a declared-xfail failure is read from the `expected_outcome` marker beside it, not from a distinct outcome value.)

### Per-run outcome

Each individual run of a test resolves to one of four outcomes:

| Outcome | When |
|---------|------|
| `pass` | All deterministic validators passed AND (for positive tests) every judge dimension scored `3` (pass) AND `output.activated` matches the test type: `true` for positive with the skill under test in `output.skills_invoked`; `false` for negative AND the `negative.correct_skill` array match rule (Section 6) is satisfied. **Direct-agent exemption (§5.2.1):** a positive test carrying `input.delegation` invokes no skill, so `output.skills_invoked` is empty by construction; for those the same rule reads on the spawned agent instead — the test's `skill` must appear among the `subagent_type`s recorded in `output.builtin_tool_calls`. Activation derives from the same signal. Everything else on this row is unchanged |
| `partial` | All validators passed AND any judge dimension scored `2` (partial) but none scored `1` (fail). For positive tests only — negative tests don't have rubric dimensions, so partial doesn't apply |
| `fail` | Any validator failed, OR any judge dimension scored `1` (fail), OR a positive test invoked the wrong skill, OR a negative test invoked the skill under test. **A validator failure also dominates a deterministic-cap abort** (`max_wall_clock_seconds`, `max_turns`, `max_tool_calls`): a run that failed a validator and then hit one of those caps is `fail`, not `aborted` — the defect is real and must not be filed under a timeout |
| `aborted` | Execution exceeded a budget guardrail (Section 15) **and no validator failed** (a concurrent validator failure demotes the three deterministic caps to `fail`, per the `fail` row). The judge is not run. Not a fail — flagged separately so it doesn't count as a quality regression. `aborted_reason` is still recorded on the run even when the outcome is demoted to `fail` |

`expected_outcome: xfail` (Section 5.1) changes how the outcome is read, matching pytest convention: an xfail-marked test that resolves to `fail` is a suppressed failure (does not count as a regression on the dashboard), and one that resolves to `pass` is an unexpected pass (investigate whether the bug is fixed and the marker can be removed). The `outcome` field keeps its real value in both cases; the marker beside it carries the suppression.

**Why `partial` is its own bucket.** A skill that's mostly correct but loses a single rubric dimension is not equivalent to one that violated the schema. Partial outcomes are visible separately so dashboards can show "correctness regressions" distinct from "quality drift." For PR gating, treat partial as fail by default; for trend tracking, keep them separate.

### Variance: runs per test

Models are nondeterministic even at `temperature=0` — tool-selection and structured-output sampling produce run-to-run variation independent of decoding temperature.

**Default: N=1 run per test.** Combined with `temperature=0` (Section 15), this gives stable, low-cost regression catching for day-to-day iteration. A single run is the right grain for PR gating, dev-time iteration, and the suite-level dashboard.

**N=3 (or higher) serves two specific cases** — reachable only through the `run_tests.py --runs-per-test N` CLI override ("Overrides" below), never from a test file, and always as a non-releasable scratch run (a committed ×3 log would let one unrelated flapper block every card, since a per-PR gate grades every test in the log):

- **Description-optimizer passes.** When the optimizer compares two SKILL.md descriptions, it relies on pass-rate deltas across the test set (e.g., 60% → 70%). At N=1 those deltas are dominated by sampling noise, so `runs_per_test: 3` on the tests being scored would be the right instrument for an optimization pass, reverting to N=1 afterward.
- **Golden-set calibration.** Tests under active senior-genealogist calibration benefit from variance detection (`flaky: true` signals an unstable test) to identify rubric items that need tightening.

For everything else, N=1 is the right choice — the cost saving is ~2.5x, and what is lost is flakiness *detection* in the committed corpus, not the obligation to fix flakiness. Surface a suspect test's flakiness deliberately (`run_tests.py --test <id> --runs-per-test 3 --runlogs-root <tmp>`), read `flaky` / `per_run_outcomes` off the scratch log, and fix whatever differs between the runs before trusting it again.

The harness executes the test N times (one for N=1, three for N=3, etc.) and stores every run in the run log (Section 10).

**Aggregated outcome.** The aggregated `outcome` is the modal per-run outcome with ties resolving toward the lower score (`fail` < `partial` < `pass`; `aborted` is its own bucket and not part of the rank order — see below).

| Per-run results | Aggregated `outcome` |
|----------------|----------------------|
| 3/3 pass | `pass` |
| 3/3 fail | `fail` |
| 3/3 partial | `partial` |
| 2 pass, 1 fail | `pass` (modal) |
| 1 pass, 1 partial, 1 fail | `fail` (tie-break down) |
| Any aborted | aborted dominates: `aborted` (also sets `flaky` if other runs disagreed) |

**Why these tie-break rules:**

- **3-way splits collapse down.** When N=3 produces three different outcomes, there is no genuine signal of correctness — the skill is unstable on this test. Collapsing to `fail` matches how engineers actually treat flapping tests: assume the worst case and investigate. The `flaky: true` flag (always set in this case) preserves the underlying instability signal for anyone reading the dashboard.
- **`aborted` dominates rather than being averaged out.** An abort means the skill hit a hard limit (max_turns, max_tool_calls, etc.) — failing to converge is itself a failure mode worth flagging, not infrastructure noise to discount. If real infrastructure noise becomes a problem (rate limit hits, network blips), the right fix is a new `aborted_reason` category that aggregates separately, not relaxing this rule. This aggregation operates on the per-run outcomes *after* the validator-dominates-cap-abort demotion in the `fail` row above: a run that failed a validator under a deterministic cap is already `fail` here, so it never lands in the `aborted` bucket, and the two computations agree by construction.

**`flaky` is a boolean flag, not an outcome.** It's true when the per-run outcomes are not unanimous. It composes orthogonally with `outcome`:

- A test with runs `(pass, pass, fail)` has `outcome: pass, flaky: true` — the modal signal says the skill is correct, but the test is unstable.
- A test with runs `(pass, pass, pass)` has `outcome: pass, flaky: false` — stable pass.
- A test with runs `(fail, fail, fail)` has `outcome: fail, flaky: false` — stable fail.

This composition cleanly handles all edge cases:

- **xfail tests:** an xfail marker changes how `outcome` is read (a `fail` is a suppressed failure, a `pass` an unexpected pass) but leaves the `outcome` value itself alone and does not affect `flaky`. An xfail test that's also flaky stays flaky.
- **Dashboard semantics:** "pass rate" excludes flaky tests by default (they aren't a stable signal either way); "flake rate" is reported alongside. **`flaky: true` is a defect to fix, not a caution light to read past.** A flaky test is not a weaker pass; it is a test that has stopped answering the question it was written to ask. Fix it or retire it — a suite with a nonzero flake rate is not green, whatever its pass rate says.

**Per-run aggregation of judge dimensions.** Within a single run, the judge produces one integer score per dimension. Across N runs the aggregated dimension score is the modal value (most common); ties resolve toward the lower score (`1` < `2` < `3`). The aggregated rationale is the rationale from the modal run. Dimension aggregation and outcome aggregation are independent — a `flaky: true, outcome: pass` test can have all-`3` aggregated dimensions, because flaky measures run-to-run *stability* and dimensions measure *per-run consensus on individual rubric items*. The reviewer-facing display should show both: "this test passed 2/3 runs; the dimensions that fired all scored `3`."

**Overrides live at the CLI, never in a test file.** The schema pins `runs_per_test` to `maximum: 1` and the loader rejects anything higher (`InvalidTestError`, "maximum of 1"), so neither multi-run case below can be requested from a test definition. The file pin is standing policy — do not propose lifting it as the fix for a flaky test. The one way to run N > 1 is the `run_tests.py --runs-per-test N` flag, which sets the value after load and makes the run non-releasable (a `scratch_` log); the cases it serves:

- `runs_per_test: 3` — description-optimizer passes (so pass-rate deltas aren't dominated by sampling noise) and golden-set calibration during rubric tuning.
- `runs_per_test: 5+` — only when calibrating a high-variance rubric dimension and you specifically need a tighter estimate of per-dimension stability.

`run_tests.py --no-tool-search` (Makefile `eval-skill ... TOOL_SEARCH=0`) is the other CLI-only override: it sends `ENABLE_TOOL_SEARCH=false`, so every tool schema is loaded up front instead of deferred behind ToolSearch. It is experiment-only — the invocation is non-releasable and writes a `scratch_` log, by the same mechanism as `--runs-per-test N` — and the run log records it as `tool_search: false` (see "Field details").

`run_tests.py --store pg` (Makefile `eval-skill ... STORE=pg`, U15) is the third: every live tool call runs on `PgS3ProjectStore` against the compose Postgres + MinIO instead of the workspace directory. `mock_mcp._run_node_eval` preloads `eval/harness/harness/pg_store_prelude.mjs` into each `node --eval`. The workspace is seeded into its own Postgres project once, right after `build_workspace` (`seed_pg_workspace`), and every tool write is mirrored back, so snapshots, validators and the judge run unchanged; a file the agent writes with its own Write tool after the seed is not imported, as on the hosted path. The run is non-releasable, records `store: "pg"`, and writes to `eval/runlogs/unit-pg/<skill>/` — committed, outside every skill's release lineage and `check_runlogs`. It is judged by parity, not graded: `make unit-pg-parity` compares each skill's Postgres results with its newest file-store log and fails on a live response that reads as a store fault. These logs are scratch-named, so the keep-newest-5 prune never touches them (~20 MB a full pass): a full re-run of a skill supersedes its earlier `unit-pg/` logs — delete them in the same PR. A partial re-run keeps them, because the parity report merges a skill's logs newest-first per test.

So in a *committed* run log `flaky` fires only on a fail-retried test (below), and a test that happened to pass its one run reads `false` whatever its real rate. **That is the instrument being partly blind, not the suite being stable** — do not cite a silent `flaky` column as evidence that a test is consistent. To check a test you suspect, surface its flakiness deliberately: `run_tests.py --test <id> --runs-per-test 3 --runlogs-root <tmp>`, then read `flaky` and the per-dimension scores off the scratch log. Treat any disagreement between those runs as a bug to fix before the test is trusted again.

**Cost impact.** Running N=3 triples skill-execution cost and judge cost (every non-aborted run is judged). Prompt caching mitigates the skill-execution side — only the test-specific tail re-runs uncached. Budget impact is roughly 2.5x rather than 3x for batched skill runs. Because N=1 is the default, this cost only applies during optimization passes and calibration work.

### Retry on fail

**The bar: each unit test passes 95–97% of the time** (lead, 2026-10-22). Two layers hold it.

**At PR time, a failed test is retried.** In a releasable suite run, a test whose single run comes out `fail` is run again up to three times (`orchestrator.FAIL_RETRIES`), stopping at the first retry that is `fail` or `aborted`. Every run is kept in `runs[]` and the aggregation above decides: `(fail, pass, pass, pass)` is `pass` with `flaky: true`; any failed retry leaves it `fail`. Scratch runs, `--runs-per-test N` probes and `make gate-skill` never retry. The review rows stay `aggregated_dimensions` — for a test that passed its retries, the passing runs' scores — and the results page shows the trace of a run matching the test's outcome.

Why three: a test passing at rate q survives its retries with probability q³. A healthy test (97.5%) clears them 93% of the time; a test a PR knocked to 50% gets through 12.5% of the time. Three is also the most for which the modal aggregate means "every retry passed" — with a fourth, `(fail, pass, pass, pass, fail)` would aggregate to `pass`.

**Over time, `make eval-health` estimates the rate, optimistically.** Rule 6 keeps out every log in which a test failed its retries, so committed first runs understate a flaky test's fail rate. It reads each test's **first** run (retries happen only after a fail, so counting them would skew the rate) across the suite's last 20 committed logs, and lists a test when its first-run fails would happen less than 10% of the time at a 95% pass rate — 2 fails for 5–10 logs, 3 for 11–20. It also lists tests that are `partial` in at least half their first runs. Each first run is scored with its log's `.ann.json` corrections where the judge scores decide the outcome — a single run, validators not failed, `dimensions_gate_outcome` true, the skill activated, and the lowest raw score equal to the stored outcome — and keeps its stored outcome everywhere else. A test is listed only when its newest first run is also non-pass; otherwise it is shown under PASSED ON THE NEWEST LOG. A snapshot or model filter was measured instead (2026-11-26): under keep-5 retention the newest skill or agent body matches only its own log in 26 of 33 suites, and the model set changed inside the window in 30 of 33, so either would leave no test at 5 logs. It is not a gate: each test it lists gets its own issue.

### Stability floor — ruled out

At `temperature=0`, Sonnet is documented as not fully deterministic — tool selection and structured output sampling produce run-to-run variation.

**That variation is the cause of a flaky test. It is not an excuse for one.** A test that only passes on some samples is under-specified, and the fix is to remove the ambiguity the sampling is exposing — sharpen the rubric dimensions that admit two readings, widen thin `judge_context`, and replace judged assertions with deterministic validators wherever the correct behaviour is a no-op.

**No regression threshold will be pinned, and none is coming.** Setting one (e.g. "pass rate drop > X% on a skill counts as a regression vs noise") needs an empirical noise characterization, which needs repeated golden-set passes. Nothing prevents running those by hand — the `runs_per_test` pin constrains a test definition, not how often you invoke the suite — and that is exactly why this is a cost decision rather than a mechanical one: five golden-set passes is a standing bill nobody is going to pay for a number that changes with every model, rubric and harness bump. The three things this section once promised — a per-skill pass-rate noise band, a regression threshold derived from it, and a monthly N=5 stability run — are not coming, and should not be planned for.

**None of that scopes a per-test bar, and one now exists.** The refusal above is about a *statistical threshold over pass rates* — a number needing a noise characterization nobody will fund. `check_runlogs.py`'s rule 6 needs no threshold and no baseline: it asks, of each test in a run log the PR adds, whether that test resolved to `fail` or `aborted`. That is a per-test question with a yes/no answer, so the cost argument above does not reach it. It reads `runs[].outcome` and consults `expected_outcome` as the suppression field. The aggregate `outcome` enum no longer carries `xfail`/`xpass` at all: suppression is read everywhere from the `expected_outcome` marker beside the outcome, so rule 6 and every other reader decide the same way from one place.

What that leaves for *pass rates* is the rule already in force: **treat any pass-rate drop as a signal to investigate manually.** There is no band to fall inside of, so "probably noise" is never an available conclusion — either you found a real regression, or you found a test that flaps, and both get fixed. Rule 6 sits underneath that as the mechanical floor: a red test in a run log the PR adds blocks outright, with no carry list and no exemption. Zero reds, not zero new reds — a suite carrying reds cannot answer whether a refactor broke something, which is the one question it exists to answer.

---

## 8. Deterministic Validators

Validators provide structural correctness checks. They run automatically after each test execution, before the LLM judge. A failure fails the test (Section 7) but does **not** skip the judge; the failing validators' names are passed into the judge prompt. Chosen over a blocking/non-blocking validator list, which would be a fourth hand-maintained validator taxonomy beside `FILE_VALIDITY_VALIDATORS`, `_COMMISSION_VALIDATORS` and the `reporting_only` tier — the judge is already handed `validator_failures` by name and can discount a defective run itself (lead ruling 2026-09-07).

**Source of truth.** The JSON Schema files under `docs/specs/schemas/` are canonical for structural validity (shape, types, enums, ID prefixes, conditional fields). The prose tables in `research-schema-spec.md` and `simplified-gedcomx-spec.md` are derived documentation — when the schema changes, update the schema file first, then resync the prose. Validators must use `jsonschema` against the schema files rather than reimplementing field/type checks in Python.

Validator results (pass/fail per check) are included in the run log and visible in the CRUD UI. Juniors see validator failures immediately.

### Validator inputs

The harness provides validators with:
- The scenario files (before state)
- The output files (after state)
- The list of MCP tool calls made (tool name, arguments, responses)

Validators compute the diff internally from before/after state.

### Universal validators (all skills)

Shared validation code in `eval/harness/validators/`. These run on every test regardless of skill.

- **Schema validation** — validates `research.json` against [`docs/specs/schemas/research.schema.json`](schemas/research.schema.json) and `tree.gedcomx.json` against [`docs/specs/schemas/tree-gedcomx.schema.json`](schemas/tree-gedcomx.schema.json). Catches required-field omissions, wrong types, invalid enum values, and ID-prefix violations. Operates on the full output. Use the `jsonschema` library against the machine-readable schemas — do not reimplement these checks in Python.
- **ID integrity** — all referenced IDs exist in the final state (`source_id` points to a real source, `person_id` points to a real GedcomX person). Operates on the full output.
- **ID format** — new entries use correct prefixes (`a_`, `c_`, `src_`, `pe_`, etc.). Operates on the diff.
- **Append-only enforcement** — existing log entries were not modified or deleted. Operates on the diff.
- **No-delete enforcement** — no entries were removed from any section. Operates on the diff.
- **Enum validation** — all enum fields use values from research-schema-spec.md Section 2. Operates on the full output.
- **Full reference-integrity validation** (`test_project_files_pass_full_validation`) — beyond jsonschema, drives the compiled TypeScript `validateParsed` (the single source of truth, `packages/engine/mcp-server/src/validation/validator.ts`, via `harness/ts_validator.py`) over `research.json` + `tree.gedcomx.json` together. Catches the integrity jsonschema cannot express: dangling `ParentChild`/`Couple` endpoints, cross-file id references (`subject_person_ids`, `gedcomx_source_description_id`), and ancestry cycles. This is what makes a from-scratch write via the `Write` tool (init-project) safe, where no writer tool ran to validate-before-persist. Called **without** `projectPath`, so it runs research + gedcomx + cross-file checks on the parsed objects with no disk access and no sidecar-integrity blast radius. Drive the compiled validator rather than re-porting it to Python — reference integrity is real logic, and a second copy would drift. **Skips (never fails) only when the compiled `build/` is absent or `node` is not installed**: `build/` is not in the run-log snapshot, so a validation *failure* on an un-built machine would wrongly red the suite; but a validator *crash* (node ran and errored) is surfaced as a failure, never mistaken for a missing build. Operates on the full output.
- **Duplicate-id detection** (`test_no_duplicate_tree_ids`) — no two tree `persons` / `relationships` / `sources` share an `id`. Kept **separate** from full validation because the TS `validateGedcomx` does not check it (it only adds ids to a set, never checks membership), and because it is pure Python it runs even when the compiled validator is unavailable. Operates on the full output.

### Skill-specific validators (per skill)

One file per skill in `eval/harness/validators/`, following pytest naming (`test_conflict_resolution.py`).

- **Ownership enforcement** — the skill only wrote to sections it owns per the ownership table in research-schema-spec.md Section 4. Operates on the diff.
- **Tool allowlist (advisory)** — warns when the skill called MCP tools not listed in its SKILL.md `allowed-tools` frontmatter. Does not fail the test — the session grants all tools. Operates on the tool calls list.
- **Skill structural rules** — requirements from SKILL.md that are deterministically checkable (e.g., "every conflict must have ≥2 competing_assertion_ids"). Operates on the diff.

### Three tiers

Validators are split into three tiers:

- **Tier 1 (gating):** `test_*` prefix. Failure = test fail. The judge still runs — only an abort skips it — and the validator's function name appears in the judge prompt under "Deterministic validators that FAILED".
- **Tier 2 (reporting):** `report_*` prefix. An `AssertionError` is a finding: it is fed to the judge as anonymous text under one of two observation slots and never gates the test outcome. A `report_*` whose signature draws only from `before_state`, `after_state`, `test`, and `skill_frontmatter` and includes at least one of `before_state`/`after_state` is state-derived and appears under "Harness observations on persisted project state"; the rest are response-derived and appear under "Harness observations on the response text". The function name goes only to the run log (`output.warnings[]` with `kind: "prose_observation"`) for traceability. Use this tier when the harness can detect a pattern but cannot decide whether it is wrong — that decision belongs to the judge.
  - **A broken tier-2 validator gates like tier 1.** A validator that declares an argument the harness does not supply, or raises anything other than `AssertionError`, is a bug in the validator rather than a finding about the run, so it fails the test and is recorded in the run log like any tier-1 failure. Its error text never reaches the judge — a harness diagnostic is not an observation about the response, and the judge is instructed to weigh whatever appears in that section.
- **Advisory:** Existing `warnings.warn()` pattern inside `test_*` functions (e.g. `test_tool_allowlist`). Not surfaced to the judge.

**A check that would fire on a large share of today's runs starts in tier 2.**
A tier-1 failure fails the test, so a new gate that fires on a third of a
suite's runs fails a third of the suite at once, whether or not those runs were
otherwise right, and the next paid run of that skill reports a regression the
change did not cause. Measure the rule over the committed run logs before
choosing: near zero, gate it; frequent, start it as `report_*`, fix what makes
it fire, and graduate it once one paid run shows zero. The worked example is
the no-derivation-wording-in-`value` rule: ruled tier 2 on 2026-09-07 at 49 of
150 record-extraction runs, and landed tier 1 (`test_value_holds_no_derivation`
in `test_record_structurer.py`) once extraction moved into code and the rate
fell to 0: none of the 30 eligible assertions (of 133, in the suite's one
committed 6-run log) carried the wording. That base is small; the next paid
record-structurer run is the first wider measure. The 2026-09-07 ruling also cited a tier-1 failure
suppressing the judge; that cost is gone (the judge still runs, above).

**A skip is recorded as its own outcome, not as a pass.** A validator that calls
`pytest.skip()` did not apply to this state and executed no assertion. It stays
non-gating — a validator that does not apply must never fail a test — but the run
log records `outcome: "skipped"` beside `passed: true`, because the two are not
the same claim and most of the corpus is the second one: **18,920 of the 49,976
validator results in the 129 committed unit run logs are skips** (re-measured
2026-09-14 over `eval/runlogs/unit/*/v1_*.json`), against 223
failures, and 177 of the 216 distinct validators have never once failed — 175
that ran and never failed, plus 2 that never ran at all. A green
`validators.passed` is therefore compatible with almost nothing having run.
**Count coverage off `outcome`, never off `passed`.**

This is an instrument, not a gate — it is what makes a skip countable, and no
outcome depends on it. The one place vacuity decides a verdict is a
`negative.grade_on_invariant` test, whose whole result rests on its
deterministic validators; that is gated **at load time** by `runnability.py`
matching the test's tags against the validator file's gate tags, and does not
want a second runtime check beside it. Replayed over the committed corpus a
runtime check fires on nothing the load-time gate does not already refuse:
1 of the 71 `grade_on_invariant` runs was vacuous
(`search-wikipedia/v1_2026-06-23_16-05-24`, `ut_search_wikipedia_007`, all 15
validators skipped). That run predates `test_no_wiki_no_write`, the tag-gated
validator added 2026-07-29; nothing has been vacuous since. The load-time gate
proves a validator *gates on* the test's tags, never that it *executes*, so a
tag-gated validator carrying a second, state-dependent skip could still go
vacuous — none does today, and nothing checks for one at run time.

What the load-time gate cannot see is a **swap**: a tag that still reaches
*some* gate, just not the one it used to, so the invariant the test was written
for stops running and the test stays green. That is a PR-time comparison, not a
runtime check, and `check_runlogs.py` rule 11 makes it: in the run log a PR
adds, a `grade_on_invariant` test may not skip (on every run) a validator that
is gated on a tag the test carried at the merge base and that passed in the
merge base's newest log — unless that validator is gone or the PR edits the
test's `negative.explanation`. A PR that edits a validator file but adds no
log for a suite is compared on the gate maps instead: a validator still gated,
but on none of the test's tags, blocks the same way.

### Conventions

- Universal validators live in `eval/harness/validators/test_universal.py`
- Skill-specific validators live in `eval/harness/validators/test_<skill>.py`, one file per skill
- Every opt-in gate tag `tag_gated_validator_tags` reports (the literal `"<tag>" not in tags` form) must be carried by a test in its suite (any suite, for `test_universal.py`) or listed with a reason in `DORMANT` in `eval/harness/tests/unit/test_tag_gate_coverage.py`, which fails otherwise
- Tier-1 validators are plain Python functions with the `test_` prefix; tier-2 validators use the `report_` prefix. Both raise `AssertionError` to signal a finding and take arguments from the same pool.
- The harness calls validators as direct function calls (not via pytest subprocess) for speed and reliability
- Developers can also run validators standalone with `pytest eval/harness/validators/ -v` for debugging — pytest invokes them with fixtures the harness provides; see `eval/harness/validators/conftest.py`. Both tiers are collected: `python_functions` in `eval/harness/pyproject.toml` lists `report_*` alongside `test_*`, without which every tier-2 validator is silently skipped by that command.

### Validator signature

Validators declare whichever subset of the available arguments they need. The harness introspects each function's signature and injects only the declared arguments. A validator that does not need an argument simply omits it from the signature.

```python
def test_log_append_only(before_state, after_state, tool_calls):
    """Tier 1 (gating): log entries never modified or deleted."""
    before_log = before_state["research_json"]["log"]
    after_log = after_state["research_json"]["log"]
    for entry in before_log:
        assert entry in after_log, f"log entry {entry['id']} was modified or removed"

def report_example_pattern(text_response):
    """Tier 2 (reporting): fires when a pattern is found in the response.
    The assertion message becomes the observation text the judge sees."""
    assert "bad pattern" not in text_response, (
        "Response contains 'bad pattern' — the record shows X but the text says Y"
    )
```

**Available arguments** (the full pool from `validator_runner.py::available_args`):

- `before_state` (dict) — `{"research_json": {...}, "tree_gedcomx_json": {...}, "files": {<path>: <content>}, "skill_frontmatter": {...}}`. Files present in the temp dir before the skill ran. `research_json` and `tree_gedcomx_json` are convenience aliases for the parsed contents of those files; absent if the test is stateless. `skill_frontmatter` is the parsed YAML frontmatter of the skill under test's SKILL.md.
- `after_state` (dict) — same shape as `before_state`, snapshotting state after the skill ran. Files created during the run appear here with no `before` counterpart.
- `tool_calls` (list) — every MCP tool call made by the skill, with the shape `{"tool": "mcp__genealogy__record_search", "args": {...}, "matched": {...}, "response_fixture": "...", "response": {...}}` (Section 10). `response` is present for `live` and unmatched (`none`) calls, and for a fixture-matched response the mock enriched — see Section 10.
- `skill_frontmatter` (dict) — the parsed YAML frontmatter of the skill under test's SKILL.md (also available inside `before_state`/`after_state`).
- `test` (dict) — the parsed test JSON dict, including `test.type`, `test.tags`, and any validator-facing blocks the orchestrator threads in.
- `skills_invoked` (list[str]) — every skill invoked through the SDK's `Skill` tool, in call order, **plus a skill loaded by a slash-command expansion at entry**, which is recorded first. See "Capturing `skills_invoked`: the PreToolUse hook, and slash entry" below for what the slash case can and cannot show.
- `blocked_context_calls` (list) — main-thread calls to subagent-only tools denied by the PreToolUse hook.
- `blocked_protected_writes` (list) — raw writes to protected project files denied by the hook.
- `blocked_owned_section_writes` (list) — `research_append` ops the shipped ownership rule refused, denied by the hook, as `{"tool", "args", "section", "rule", "caller"}`. Empty is the healthy case; `test_no_out_of_lane_section_writes` gates on it.
- `attempted_mcp_calls` (list) — MCP calls the model emitted that never reached a fixture match.
- `text_response` (str) — every assistant turn's text, narration and closing reply both included (not the final reply alone), joined with a `"\n\n"` boundary between turns (`"\n\n".join(text_chunks)` in `skill_runner.run_skill`, where each `text_chunks` entry is already one turn's own text blocks joined with no separator — they're one utterance). Empty when the run produced no assistant text. Use it for a **literal** property of the text — a phrase that must never appear, an identifier that must be named — and **not** to re-grade prose quality, which is a rubric dimension's job. A validator that tries to score how well the reply reads becomes a dimension nobody can tune. The case it exists for: a reply-shape rule a skill body states outright ("One sentence only", "do not restate the article content") is graded unevenly by a judge — on `search-wikipedia`'s run `v1_2026-08-22_10-20-08` the `Reply economy` dimension caught a narrating reply on one test and scored a byte-identical shape 3 on another, quoting a reply it had not been given.
- `activated` (bool | None) — whether the skill activated (derived by `derive_activated`). `None` = unknown (e.g. abort before derivation).
- `num_turns` (int) — SDK-reported turn count. 0 when absent or on early abort. On a negative test's routing short-circuit this is the real count of assistant turns streamed before the hook denied the routed skill's launch — not 0 — for the same reason a wall-clock timeout already records real streamed turns rather than 0.
- `output_tokens` (int) — SDK-reported output token count. 0 when absent or on early abort. See `no_result_message` below for the one case where this 0 is not a real count.
- `no_result_message` (bool) — true when the run ended before a `ResultMessage` ever arrived even though it is not an abort: the negative-test routing short-circuit, and a `stop_at_stub` stop, which shares its exit. `num_turns` above has a real answer on this path (it is not read off the `ResultMessage` — see its own entry); `output_tokens` does not, since no partial token count exists before a `ResultMessage`. This field is what distinguishes that 0 from a skill that genuinely used no output tokens. Shape choice: the alternative considered was making `num_turns`/`output_tokens` nullable instead of adding this flag, and rejected — neither field has a null branch today, so nullable would be a schema change in both mirrors, would break every `int(...)` summation site, and would silently disable `test_universal.py`'s V8 guard (`num_turns != 0 or output_tokens != 0`, which becomes vacuously true against `None`). The sibling-flag shape keeps both fields real integers everywhere, so no consumer arithmetic and no existing validator needed to change.
- `aborted_reason` (str | None) — abort reason if the run was aborted (e.g. `"max_wall_clock_seconds"`, `"sdk_stream_silence"`, `"quota_exhausted"`, `"error"`). `None` when the run completed normally.
- `suppressed_post_deny_calls` (array of objects, optional) — MCP calls made in the turn AFTER the routing short-circuit's hook denied the hand-off (a negative test's, or a `stop_at_stub` stop). That turn is the model reacting to the deny, not the skill working, so its text, its turn count and these calls are all withheld from the run's own record. They are still written here rather than dropped, because dropping them made two things uncheckable from any run log: whether a reaction call ever executes at all, and whether one ever names a tool the mock server does not register. Read asymmetrically on purpose — the orchestrator's `unmatched_tool_call` gate counts them on the attempted side (so an executed, fixture-matching reaction call cannot raise `covered` while the left side stays flat and mask an uncovered call from an earlier turn) and scans them for unregistered names; `_build_warnings`' `uncovered_tool_call` advisory does **not**, so a deliberately stopped run collects no advisory for a turn it never owned. Absent when the run suppressed nothing.
- `subagents` / `subagent_capture_status` / `main_thread` (optional) — each thread's **busiest moment** (`peak_window_tokens`: the tallest single window it read, a max over its messages, never a sum), its compactions (one `{trigger, pre_tokens, post_tokens}` per compaction; the **count** is the signal, since a peak saturates once a thread compacts) and the models it ran on. Each `subagents` entry also carries `tool_messages`: the bare tool names each assistant API message called, one list per message that called any, in order — calls in one list ran side by side in one round trip, which `output.tool_calls` (no message id) cannot show. Read from the SDK's own transcripts by `_capture_context_meters` in `_execute_skill_with_retry`, which must run **before** `cleanup_session_store` deletes them — `test_capture_runs_before_session_cleanup` pins the order. `subagents` covers helpers, including the agent under test on a direct-arm test (behind the relay); `main_thread` is the parent session, where a routed test's skill runs. Absent — never zero — on a log written before the capture existed and on a run that aborted before execution. `make unit-report` prints them.
- `error` (str | None) — the SDK's own error string for an aborted run, plus whichever rate-limit signals fired. `None` when the run completed normally, or when it aborted before the SDK produced one (the pre-execution runnability gate). On a routing short-circuit that also detects a genuine subscription-quota rejection, `aborted_reason`/`error` survive rather than being cleared with the rest of the short-circuit's abort state — see `skill_runner.run_skill`'s routing-short-circuit branch.

Validators compute the diff between `before_state` and `after_state` internally. The harness does not pre-compute the diff for validators — they have full state for cases like the append-only check that need to compare collections, not just diffs.

### Invocation

The harness calls validator functions directly and catches assertion errors:

```python
def run_validators(skill_name, before_state, after_state, tool_calls):
    results = []

    for fn in get_test_functions(test_universal):
        results.append(run_one(fn, before_state, after_state, tool_calls))

    skill_module = load_skill_validators(skill_name)
    if skill_module:
        for fn in get_test_functions(skill_module):
            results.append(run_one(fn, before_state, after_state, tool_calls))

    return results

def run_one(fn, before_state, after_state, tool_calls):
    try:
        fn(before_state, after_state, tool_calls)
        return {"name": fn.__name__, "passed": True, "error": None}
    except AssertionError as e:
        return {"name": fn.__name__, "passed": False, "error": str(e)}
```

The `research-schema-spec.md` ownership table is the source of truth for structural invariants. The machine-readable schemas under `docs/specs/schemas/` are the source of truth for shape validity — universal validators should use `jsonschema` against those rather than reimplementing field/type checks.

---

## 9. Pre-flight Conditions

Before the harness executes a test, it runs the runnability gate below. Test authoring workflow lives in [`eval-crud-ui-spec.md`](eval-crud-ui-spec.md); senior review cadence, calibration protocols, and Phase 1 bootstrap sequencing live in [`docs/skill-mcp-testing-plan.md`](../skill-mcp-testing-plan.md). This section covers only what the harness checks.

### Runnability gate

The harness refuses to execute a test if any of the following are true. The check runs before the skill is launched; the run log is written with `outcome: aborted` and `aborted_reason: not_runnable`.

| Condition | Why blocked |
|-----------|-------------|
| `scenario_notes` is a non-empty string | The scenario doesn't match the test's stated needs. Running anyway grades the skill against the wrong reality |
| The referenced `scenario` directory does not exist | Test points at a scenario that hasn't been created |
| Any referenced fixture in `mcp_fixtures` does not exist | Test points at a fixture that hasn't been created |
| The scenario's `research.json` or `tree.gedcomx.json` does not validate against its schema (and the test does **not** set `intentionally_invalid`) | A broken scenario silently fails every test that uses it; gate it instead. A test that opts in via `intentionally_invalid: true` (Section 5.8) is exempt — it needs the invalid input |
| The skill referenced by `test.skill` does not exist in `packages/engine/plugin/skills/` | Test points at a skill that has been removed or renamed |
| The skill's `rubric.md` does not exist or fails to parse per the format in Section 7 | The harness can't compute `rubric_hash`, can't load dimensions, and the judge prompt slot would be empty. Block rather than grade against an empty rubric |
| For MCP-calling skills (`allowed-tools` non-empty in frontmatter), the `rubric.md` has no tool-usage dimension | Section 7 requires at least one tool-usage dimension (substring match against `tool usage`, `argument quality`, `response interpretation`, `tool selection`, `mcp tool`, `tool work`, `tool call`, or `fixture` in any dimension name). Block rather than grade tool quality with no rubric dimension covering it |
| For negative tests, any entry in `negative.correct_skill` is neither a directory under `packages/engine/plugin/skills/` nor a file under `packages/engine/plugin/agents/` | A typo silently produces an unsatisfiable test — Claude can route correctly and the test still fails. Catch at gate time with a clear "correct_skill[i]='X' is neither an existing skill … nor an existing agent" message |
| Any entry in `execution.stub_skills` (Section 5.7) is neither a directory under `packages/engine/plugin/skills/` nor a file under `packages/engine/plugin/agents/` | The hook matches a stub by exact name, so a typo is a silent no-op: a `Skill()` callee executes for real, and an agent is denied by default but without the stub's canned text; either way the run log looks identical to a working stub. Unlike `correct_skill` there is no xfail exemption — a stub naming a not-yet-built skill could never fire, so it is always a typo |
| Any entry in `execution.run_agents` (Section 5.7) names no file under `packages/engine/plugin/agents/`, names the suite's own agent, is also in `stub_skills`, or is a negative test's `correct_skill`; or a direct-arm test sets `run_agents` at all | Each is an opt-in that could never take effect: a typo matches no spawn, the own agent already runs live, a name in both lists is ambiguous, the negative-routing short-circuit denies a `correct_skill` spawn before the opt-in is read, and a direct-arm dispatcher spawns only the suite's own agent |
| An agent named in `execution.run_agents` calls a fixture-backed tool that no `mcp_fixtures` entry covers | The agent runs live, so its first call to that tool trips `unmatched_tool_call` and aborts the run. The message lists each uncovered tool per agent |
| A positive test in a routing suite (a unit-test directory whose SKILL.md names an `@plugin:` agent) lists no `execution.stub_skills` | Every hand-off is denied by default, but the ownership validators skip only on a listed stub, so they would grade the router's denied hand-offs as its own writes |

The CRUD UI ([`eval-crud-ui-spec.md`](eval-crud-ui-spec.md)) surfaces non-runnable tests so authors can see their tests are waiting on dev work without burning runs.

---

## 10. Run Log Format

When the harness executes a unit test, it writes a run log to:

```
eval/runlogs/unit/<skill-name>/v{N}_YYYY-MM-DD_HH-MM-SS.json   # full skill run, committed
```

The timestamp is UTC second-resolution, filename-safe (no colons). Same-second collisions raise `RunlogCollisionError` rather than overwriting the prior log; v1 serial execution makes collisions rare, so the operator simply waits a second and re-runs.

The scheme (committed `v{N}_<ts>` run logs, of which the harness keeps the newest 5 per skill, and gitignored `scratch_` runs) is in `eval/harness/harness/versioning.py`; `eval/CLAUDE.md` "Run log naming" describes it.

**Annotations** use the per-PR convention defined in `docs/per-pr-review-workflow.md` §2.3 and the schema at [`docs/specs/schemas/ann.schema.json`](schemas/ann.schema.json):

```
<run log name>.ann.json    # team's corrected grades for this run, e.g. v1_2026-09-29_08-50-54.ann.json
```

One `.ann` file per run log per PR, written by the team submitting the PR. Senior feedback flows through GitHub PR comments — there is no separate `.adj` adjudication file.

**Optimizer runs** (description-optimizer + body-optimizer passes per master testing plan Appendix C) write to a separate subdirectory:

```
eval/runlogs/optimizer/<skill-name>/<model-version>/YYYY-MM-DDTHH-MM-SSZ.json
```

These are excluded from cross-PR comparison and from the `.github/workflows/check-runlogs.yml` Action's runlog-count check. They are not annotated.

### Run log schema

A run log represents N runs of one test (N from `runs_per_test`, default 1), plus up to three fail-retries when the first of a single run fails (Section 7, "Retry on fail"). The top-level `outcome` is the aggregated outcome (Section 7); per-run detail lives in `runs[]`, first run first. Machine-readable schema: [`docs/specs/schemas/run-log.schema.json`](schemas/run-log.schema.json).

```json
{
  "test_id": "string (ut_ prefix, references the test JSON)",
  "skill": "string (skill directory name)",
  "test_type": "string (positive | negative)",
  "expected_outcome": "string (pass | xfail — echoed from the test JSON)",
  "timestamp": "string (ISO 8601 with timezone of the first run)",

  "harness_version": "string (semver of the harness package — e.g. 0.4.2)",
  "model": "string (pinned model version, e.g. claude-sonnet-4-6-20250514)",
  "judge_model": "string (e.g. claude-sonnet-4-6)",
  "rubric_hash": "string (SHA-256 of eval/tests/unit/<skill>/rubric.md at run time)",
  "judge_prompt_hash": "string (SHA-256 of eval/harness/judge/prompt.md at run time)",
  "judge_render_hash": "string (optional: SHA-256 of the normalized AST of the code that renders the judge's input)",
  "instrument": "object (optional: validators.{suite,shared}, tools.{fixture,live}, live_modules)",

  "scenario": "string or null (scenario directory name)",
  "mcp_fixtures": ["string (fixture file names used)"],

  "outcome": "string (pass | partial | fail | aborted)",
  "flaky": "boolean (true when per-run outcomes are not unanimous)",
  "grading_mode": "string (dimensions | invariant | routing | trigger) — what decided this outcome; OPTIONAL, absent on run logs written before this field existed",
  "dimensions_gate_outcome": "boolean — whether the judge dimensions could change this outcome; false on `invariant`, `routing` and `trigger` tests, where they are diagnostic only. OPTIONAL, same reason",
  "outcome_summary": {
    "per_run_outcomes": ["string (one entry per run: pass | partial | fail | aborted)"],
    "aggregated_dimensions": [
      {
        "source": "string (base | rubric)",
        "name": "string",
        "score": "1 | 2 | 3 | null  (modal across runs; 1=fail, 2=partial, 3=pass; null=N/A, and note a validator-failing run contributes nothing here at all)",
        "rationale": "string (rationale from the modal run)"
      }
    ],
    "review_dimensions": "same item shape — the rows a human annotates. Equal to aggregated_dimensions, except when every judged run failed a validator: then the modal over those runs, since the aggregate is empty by ruling. OPTIONAL, absent on run logs written before this field existed; readers fall back to aggregated_dimensions"
  },

  "totals": {
    "duration_ms": "number (sum of all runs)",
    "input_tokens": "number",
    "cached_input_tokens": "number (cache hits — should be substantial across N>1 runs)",
    "cache_creation_input_tokens": "number (cache WRITES — priced 20x reads at the 1-hour rate in e2e/pricing.py)",
    "output_tokens": "number",
    "skill_cost_usd": "number (sum across runs)",
    "judge_cost_usd": "number (sum across runs)",
    "total_cost_usd": "number"
  },

  "runs": [
    {
      "run_index": "number (0-based)",
      "run_id": "string (run_<test_id>_<timestamp>_<run_index>)",
      "outcome": "string (pass | partial | fail | aborted)",
      "aborted_reason": "string or null (limit name, `not_runnable`, `unmatched_tool_call`, or `quota_exhausted` when outcome is aborted; null otherwise)",
      "error": "string or null (the SDK's error string plus any rate-limit signals; optional, absent in run logs written before it existed)",
      "duration_ms": "number",
      "input_tokens": "number",
      "cached_input_tokens": "number",
      "cache_creation_input_tokens": "number",
      "output_tokens": "number",
      "model_usage": "object (per-model ledger, keyed by model id; the token fields above are its column sums)",
      "subagents": "array (optional; one summary per subagent — agent_type, usage, peak_window_tokens, compactions, models, duration_seconds, tool_messages; written with subagent_capture_status, absent when no capture ran)",
      "subagent_capture_status": "string (optional; captured | matched_no_transcripts | no_cache_dir | error)",
      "main_thread": "object (optional; the parent session's peak_window_tokens, compactions, models; absent when its transcript could not be read)",
      "skill_cost_usd": "number",

      "output": {
        "text_response": "string (Claude's full response text — reasoning, explanations, instructions)",
        "activated": "boolean (derived from Section 6 rules — true if the skill under test substantively activated)",
        "skills_invoked": ["string (skill directory names invoked during this run, in order; a slash-command entry is recorded first)"],
        "file_changes": {
          "research.json": {
            "sections_modified": ["string (section names that changed)"],
            "diff": {
              "<section_name>": {
                "added": ["object (new entries, full content)"],
                "modified": [
                  {
                    "id": "string",
                    "changed_fields": {
                      "<field_name>": {
                        "before": "any",
                        "after": "any"
                      }
                    }
                  }
                ],
                "deleted": ["object (should always be empty if validators pass)"]
              }
            }
          },
          "tree.gedcomx.json": "same structure as research.json, or null if unchanged"
        },
        "tool_calls": [
          {
            "tool": "string (full tool name, e.g. mcp__genealogy__record_search)",
            "args": "object (arguments Claude actually passed)",
            "expected_args": "object or null (canonical expected args from the matched fixture's `args` block; null when no fixture matched)",
            "matched": {
              "kind": "string (predicate | live | none)",
              "index": "number or null"
            },
            "response_fixture": "string or null (fixture file name that provided the response; null when kind is `none`, and `live:<tool>` when the call ran against a real tool)",
            "response": "the tool's response — present when kind is `live` or `none`, AND for a fixture-matched response the mock enriched after selecting it (a `staged`/`ranked`/`rankingSkipped` key); absent for a plain `predicate` match, whose response is recoverable from `response_fixture` + `matched.index` at that commit"
          }
        ],
        "builtin_tool_calls": [
          {
            "tool": "string (built-in tool name, e.g. Read, Write, Grep)",
            "args": "object (the call's arguments, each value stringified and cut at 200 chars)",
            "agent_id": "string (present only when the call came from inside a Task-spawned subagent)"
          }
        ],
        "files_created": ["string (paths of new files created, relative to cwd)"]
      },

      "validators": {
        "passed": "boolean",
        "results": [
          {
            "name": "string (validator function name, e.g. test_log_append_only)",
            "passed": "boolean",
            "error": "string or null (assertion error message when failed; skip reason when skipped)",
            "outcome": "passed | failed | skipped — what the validator DID. A skip carries passed:true and is non-gating, so `passed` alone cannot tell 'the property holds' from 'nothing looked'. Absent on run logs written before this field; read those by testing `error` for a leading \"skipped: \""
          }
        ]
      },

      "judge": {
        "skipped": "boolean (true when the run was aborted, or the judge call raised; a validator failure alone does NOT skip the judge)",
        "dimensions": [
          {
            "source": "string (base | rubric)",
            "name": "string (dimension name)",
            "score": "1 | 2 | 3 | null  (1=fail, 2=partial, 3=pass; null=N/A — any rubric dimension whose situation the fixture never created, Tool Arguments on a run with zero MCP tool calls, or Correctness/Completeness coerced on a correctly-routed negative test)",
            "rationale": "string"
          }
        ],
        "judge_cost_usd": "number (0 when skipped)"
      }
    }
  ]
}
```

**Field details:**

- **`outcome`** — the real aggregate across runs per Section 7 (`pass | partial | fail | aborted`). Suppression is read from the `expected_outcome` marker beside it: a `fail` on an `xfail`-marked test is a suppressed failure (the bug is still there, as expected — not a regression), and a `pass` on one is an unexpected pass (investigate — the marker may be stale). Matches pytest convention.
- **`flaky`** — true when the per-run outcomes are not unanimous. Composes orthogonally with `outcome` (Section 7). A test can be `outcome: pass, flaky: true` (modal-passing but unstable).
- **`harness_version`** — the version of the harness package. Not an invalidation signal: it is a hand-bumped literal that nothing gates on. `instrument` is.
- **`instrument`** (envelope, optional) — what produced and graded the run: a normalised-AST hash of the suite's validator file and of the shared ones (`test_universal.py`, `validators_lib.py`, and every harness module the validator files import, transitively), the advertised tool schemas split into the suite's fixture-served tools and the LIVE_TOOLS, and the compiled module of each live tool the run called. Computed by `eval/harness/harness/instrument.py`; checked by `check_runlogs.py` rule 2c (see `eval/CLAUDE.md`).
- **`rubric_hash` / `judge_prompt_hash`** — SHA-256 of the rubric and judge prompt template files at run time. A change to either silently invalidates historical scores; recording the hash forces a re-baseline rather than letting old runs look comparable.
- **`judge_render_hash`** (envelope, optional) — SHA-256 of the normalized AST of the code that *renders* the judge's input, as distinct from the prompt template `judge_prompt_hash` covers. Derived by an AST walk at hash time from five roots — `_run_judge`, `grade`, `_create_message_with_retry`, `render_prompt_parts` and `_grading_tool_for_rubric`, the boundary being everything that decides the bytes sent to the judge — following calls across harness modules, plus every module-level constant those functions read and the whole of `harness/scenario_brief.py`. A hand-written list was rejected: the "Not covered" list beside the instrument fingerprint went stale exactly that way. It exists because a slot is filled as a *value* rather than edited in the template, so changing the code that computes one moved no fingerprint and left every committed log active while the judge saw different text — the case recorded in Section 15 for `{skills_invoked}`. Computed by `eval/harness/harness/instrument.py` and checked by `check_runlogs.py` rule 2b's render half, which **recomputes** rather than blocking on "file touched", so an edit outside the render graph passes. On a log the PR did not add it goes further and compares the hash the PR's *base* computes (`base_judge_render_hash`, read from the workflow's `BASE_TREE` checkout): equal means the PR moved nothing, so a mismatch against the log's stamp is debt inherited from whichever PR moved the render code, and it warns rather than blocking. With no base to read, and on a log the PR adds, it blocks as before. Absent on logs written before the field, which that rule warns on rather than blocking; `make judge-regrade` stamps it. Deliberately a separate field rather than a widening of `judge_prompt_hash`: the eval app recomputes the prompt hash in TypeScript and cannot reproduce a Python AST digest, so widening it would make the app's drift badge report every log as drifted forever.
- **`judge_model`** — identifier of the judge model used for this run log (optional, envelope-level; absent on logs committed before the field was added). Lets a judge-model change be dated and compared rather than silently invalidating historical scores. Reversed the earlier "project-global, not per-run-versioned" rule (`eval/CLAUDE.md` § "Model Pinning"); `make judge-regrade` stamps this field alongside the refreshed `judge_prompt_hash` on each regraded log.
- **`store`** (envelope) — `"pg"` under `--store pg`; absent on the file store, as on every earlier log. Also picks the directory: `unit-pg/` instead of `unit/`.
- **`tool_search`** (envelope) — `true`, or `false` under `--no-tool-search`. Written on every log the harness writes, the default included; optional in the schema and absent on logs written before it existed, which all ran with tool search on and are read that way. Recorded so `make unit-compare` names a differing setting ("run settings that differ") instead of reporting a cost move with no changed file as wobble.
- **Every token field covers every model the run touched** — the main thread plus
  any plugin agent it delegated to. They are read from the SDK's per-model ledger
  (`model_usage`), which the CLI documents as covering the same calls as
  `total_cost_usd`, and NOT from the ResultMessage's `usage` block, which may
  carry a per-turn main-loop value. Reading `usage` is what made a skill-agent
  pair look 72% cheaper in output tokens while its cost went up: the agent's
  tokens were billed and uncounted. A run's `model_usage` with more than one key
  is the record of what an agent's `model:` pin actually cost; use it, rather
  than the sums, when attributing spend between the two halves of a pair.
- **`totals.cache_creation_input_tokens`** — cache WRITES, priced at **20x**
  cache reads at the 1-hour rate the repo's table uses (`eval/harness/e2e/pricing.py`,
  which measured the 5-minute rate at 12.5x and rejected it). Without it a run log cannot be reconciled against its own
  `skill_cost_usd`, so a divergence between tokens and cost cannot be told from a
  missing column. It is not part of the cache-hit rate below, which is a read
  statistic.
- **`totals.cached_input_tokens`** — input tokens served from the prompt cache. **`input_tokens` and `cached_input_tokens` are disjoint: `input_tokens` counts only the tokens NOT served from cache**, so the two are added to get the prompt total and never subtracted from one another. Read the cache hit rate as a share of that total — `cached_input_tokens / (cached_input_tokens + input_tokens)` — which should be 50%+ for a batched skill suite (all tests for one skill run consecutively) even at N=1, because the skill prompt is identical across tests within the batch. With N=3 batched, expect 70%+. Lower numbers indicate caching isn't firing and costs will be higher than estimated in Section 11. Stating it against `input_tokens` alone is unstateable rather than merely imprecise: on a warm cache the cached count routinely exceeds the fresh one, so the ratio runs into the thousands of percent.
- **`outcome_summary.aggregated_dimensions`** — modal dimension scores across runs (ties resolve toward the lower score). Used by dashboards and `gate-skill`; per-run dimension scores remain in `runs[].judge.dimensions`. A validator-failing run contributes nothing here. The scores always match what the entry's own runs produce (`check_runlogs.py` rule 12). On a log other than a suite's latest, the representative `rationale` beside each score is indicative only, and `runs[].judge.dimensions` is authoritative: an early regrade refreshed `outcome` alone and left older summaries' prose describing the grading it replaced, and that prose is kept.
- **`outcome_summary.review_dimensions`** — the rows a human annotates, and the array the review sampler, CI rule 3, `judge-report` and the CRUD UI all read (`review_sample.py::review_dimensions`, mirrored by `lib/types.ts::reviewDimensions`). `judge-report` is on this side, not the baseline side, because it counts gradings against corrections: on the aggregate a validator-failing test's correction would be credited against a grading the aggregate never held. Equal to `aggregated_dimensions` whenever that has rows; when it has none because every judged run failed a validator, the modal over those runs instead — so a validator-failing test is `fail`, scored, and reaches the mandatory review slot rather than looking ungraded. Empty only when nothing was judged. Optional: absent on run logs written before it existed, where the readers fall back to `aggregated_dimensions` and every committed annotation stays complete under the rule it was written to.
- **`grading_mode` / `dimensions_gate_outcome`** — what decided the outcome, and
  whether the judge dimensions had any part in it. `invariant` (a
  `grade_on_invariant` negative, decided by its tag-gated validator alone),
  `routing` (a negative with a non-empty `correct_skill`, decided by which skill
  fired) and `trigger` (a positive tagged `grade:trigger`, decided by activation
  alone — see below) all grade the dimensions **diagnostically**: a dimension
  scored 1 beside `outcome: "pass"` is designed, not a defect. `dimensions`
  covers ordinary (untagged) positive tests and out-of-scope negatives
  (`correct_skill: []`), where a 1 does force a fail. Because a `grade:trigger`
  positive is decided on activation, its judge call is diagnostic exactly as a
  negative's is, so a skipped/errored judge does **not** fail it (the trigger
  verdict owns the outcome after the usual activation + `skills_invoked`
  checks) — unlike an ordinary positive, which fails on an empty judge.

  Without these two fields the run log renders all four cases identically, and a
  reader has to know `grade_on_invariant` exists, find the test JSON, then read
  `_compute_outcome` to tell a designed contradiction from a broken one. That
  ambiguity produced a confident, incorrect correctness claim inside a PR
  approval. Both are optional: a run log written before they existed omits them,
  and absent means "this predates the field", which is what a reader needs —
  hence omitted rather than written as `null`.
- **`tool_calls[].response`** — what the mock returned. Recorded wherever the
  content exists nowhere else on disk, and omitted where git already holds it:

  - **`live` and unmatched (`none`) calls** — recorded. Nothing else on disk has
    them, and `live` is the case the `person_evidence` guardrail calibration
    needs.
  - **A fixture-matched response the mock ENRICHED** — recorded. The mock rewrites
    a matched response after selecting it and before logging it (`staged`,
    `ranked`, `rankingSkipped`), so what the skill saw is not the stored fixture;
    `staged.resultsRef` comes from `randomUUID()` and exists in no commit. Up to
    420 committed calls are in this state — the ones passing a `projectPath`,
    which all three enrichment paths require. The rule keys on those marker keys rather
    than on the three tools that have them today, so a fourth tool gaining
    staging is covered without a code change.
  - **A plain `predicate` match** — omitted, and recoverable from
    `response_fixture` plus `matched.index` at that commit. Analysis that needs
    one reads the fixture.

  **The size trade, both halves.** Omitting plain predicate matches is the
  saving; retaining `live` is the cost, and `live` is the majority — as of
  2026-08-26, 4,399 of 7,796 recorded calls against 3,381 predicate. **Re-measure
  before requoting:** retention keeps only the newest 5 run logs per skill, so
  the corpus churns under these numbers — this same count read 7,718 on 08-24 and
  7,773 earlier on 08-26. There is no per-field cap here,
  unlike `builtin_tool_calls`' 200-char argument cut or the e2e capture strip.
  What bounds growth instead is unit retention: the newest 5 run logs per skill
  (`prune_old_candidates`), which caps the corpus regardless of per-log size.
  State that when quoting a size figure — the largest committed run log is
  1.8 MB, and this field grows it.

  **Stratified scoring.** Each dimension carries `source: base | rubric`. The base dimensions are a fixed set (3, though Tool Arguments may be N/A), but the number of `rubric` dimensions varies per skill, so suite-level pass rates are only apples-to-apples within a single `source` bucket. Dashboards should compute and track `base_pass_rate` and `rubric_pass_rate` separately for each skill — combining them into a single rate makes the denominator drift as rubric counts change across skills. (`judge_context` is not scored, so it produces no dimensions and no pass-rate bucket.)

- **`runs[].output.activated`** — derived boolean from Section 6's `activated` definition. Positive tests pass when `activated: true`; negative tests pass when `activated: false`. Having it as a derived field keeps Section 7's outcome formulas simple and prevents drift between activation logic and grading logic.
- **`runs[].output.skills_invoked`** — the skill(s) Claude actually invoked, whether through a `Skill` call or a slash-command entry. Combined with `activated`, drives the wrong-skill check for positive tests and the `correct_skill` array match for negative tests (Section 6).
- **`runs[].output.tool_calls[].matched`** — distinguishes calls that hit a fixture (`kind: "predicate"`) from unmatched calls (`kind: "none"`, which returned a `fixture_not_found` error to the skill). Any unmatched call aborts the run with `aborted_reason: unmatched_tool_call` (Section 15) — the skill ran against an error response, so the run isn't scored.
- **`runs[].output.builtin_tool_calls`** — every non-MCP tool call the run made (`Read`, `Write`, `Grep`, `Skill`, `Task`, …), in call order. Optional and **omitted entirely when the run made none**, so historical run logs stay valid and an unchanged run writes unchanged output. MCP calls are excluded — they are already in `tool_calls` and `attempted_mcp_calls`. `agent_id` is present only when the call came from inside a Task-spawned subagent and absent on the main thread, which is what distinguishes "a subagent read the reference file" from "the router read it". Argument values are stringified and truncated to 200 characters, so a `Write` cannot carry a whole file body into the committed corpus; the truncation is silent, with no marker. Telemetry only — nothing grades, gates, or aborts on it, and it does not count toward `max_tool_calls`.
- **`runs[].output.tool_calls[].expected_args`** — the matched fixture's `args` block (the canonical expected args), copied so the trace view and judge prompt can render expected/actual side-by-side without re-reading the fixture file. Null when no fixture matched.
- **`runs[].output.text_response`** — Claude's full response, not truncated. If a single run's text exceeds 100 KB, the harness writes it to a sidecar file (`runs/<run_id>.text.md`) and stores a reference (`{ "ref": "runs/<run_id>.text.md" }`) in the log instead, to keep the JSON tractable.
- **`runs[].output.file_changes.diff`** — structured diff with full before/after values for modified fields. For a modified entry, fields that didn't exist on the `before` object are emitted as `{"before": null, "after": <value>}` (added field); fields removed from the `after` object are emitted as `{"before": <value>, "after": null}` (removed field). Use literal `null`, not absent keys, so the judge always sees a uniform shape. `deleted` should always be empty (no-delete enforcement); if it's not, the validator already caught it.
- **Tool call repetition.** A fixture has no usage limit — it fires on every call whose `args` match its predicate (Section 3.2). A skill that calls a tool repeatedly with the same arguments therefore receives a copy of the same response each time. The judge sees every tool call in `runs[].output.tool_calls`, including repeats — tool-usage rubric dimensions (Section 7) should consider call-count plausibility ("did the skill make ~the right number of calls for the task?") rather than assuming each call returned new data.
- **`runs[].aborted_reason`** — one of `max_turns`, `max_wall_clock_seconds`, `max_tool_calls`, `max_input_tokens_per_turn`, `sdk_stream_silence` (the per-message watchdog in `skill_runner` fired because no SDK message arrived within `sdk_message_silence_seconds`, indicating an upstream stall mid-generation; the orchestrator retries this reason like `error`), `not_runnable` (Section 9 runnability gate), `unmatched_tool_call` (Section 15 — the skill called a tool no fixture covers), `quota_exhausted` (the seat's subscription limit refused the call), or `error` (the SDK or harness raised an uncaught exception during skill execution). Null when the run was not aborted.
- **`quota_exhausted` is split out of `error` because it is not transient.** The limit is deterministic until the seat's window resets, so retrying spends attempts in seconds against something that clears in hours. It is deliberately absent from both `_ALWAYS_RETRYABLE_ABORTS` (orchestrator) and `_TRANSIENT_ABORT_REASONS` (run_tests) — membership in either would restore the retry or feed the abort-storm breaker's ratio arithmetic. One such abort stops the suite submitting new tests and promotes what finished to a `scratch_` log, so no releasable `v{N}` is minted from a run a quota cut short. Classified from one structured signal — `RateLimitEvent.rate_limit_info.status == "rejected"`, the only one that cannot come from a per-minute API limit, since every `RateLimitType` literal is a subscription window — with a text match on the CLI's display string as a documented last resort. `ResultMessage.api_error_status` and `AssistantMessage.error == "rate_limit"` are recorded as evidence but do not classify: in `api_key` mode either can be an org per-minute limit this repo treats as transient (`harness/auth.py`, `harness/judge.py`), and misreading one discards a whole paid run. **No CI job can produce a real subscription quota**, so a green suite proves the classifier's branch, not that the predicate matches a live quota — whichever signals fire are recorded in `runs[].error` on any run that aborts, so the next occurrence settles which one fires. A healthy run persists none of them — `error` is set on failure paths only.
- **`runs[].error`** (str | None, optional) — the SDK's own error string for an aborted run, plus whichever rate-limit signals fired. Optional rather than required, so already-committed run logs stay valid. Before it existed the only trace of *why* a run aborted was inside `output.text_response`, which is not anywhere a reader looks: a subscription quota sat there unread while the PR that shipped the run described it as an SDK error.
- **`runs[].validators.passed`** — top-level boolean per run for at-a-glance status.
- **`runs[].judge.skipped`** — true when the run was aborted, or when the judge call itself raised (`error` is then non-null). When skipped, `dimensions` is `[]` and `judge_cost_usd` is 0. A validator failure alone no longer skips the judge: those runs carry dimensions in `runs[].judge.dimensions`, are excluded from `outcome_summary.aggregated_dimensions`, and reach human review through `outcome_summary.review_dimensions`.
- **`totals.skill_cost_usd` + `totals.judge_cost_usd`** — separated so the UI can show skill execution cost vs judge cost independently.

---

## 11. Cost

### Model selection

| Role | Model | Rationale |
|------|-------|-----------|
| Main thread (a skill suite's skill, an agent-keyed suite's dispatcher or router) | `packages/engine/plugin/main-thread.json`'s model and effort, passed as `--model` / `--effort` | The one setting the hosted alpha and beta and both harnesses run. A skill cannot set its own model or effort. |
| Agent-keyed suite: the agent | Its own `model:` / `effort:` frontmatter | Applied by the CLI to the subagent on every surface, Cowork included, and outranks the session's effort. |
| LLM judge | Sonnet 4.6 | Sonnet 4.6 since 2026-11-06 (lead). Haiku misread a note it quoted on `ut_citation_007` (0/3 vs Sonnet 3/3), and per-misread judge lines did not converge. |

**Alternative judge model:** Gemini 2.5 Flash (~$0.15/1M input, $0.60/1M output) is ~20x cheaper than Sonnet 4.6 for the judge role. If Google APIs are already in use, Flash is a viable option that reduces judge cost from ~$0.05 per judged run (Sonnet 4.6, measured 2026-11-16) to ~$0.0025, if it reads the evidence as well. The harness should support configurable judge model selection so the cheapest adequate model can be used.

### Cost optimizations

1. **Judge model.** The biggest cost lever. Haiku 4.5 costs a third of Sonnet 4.6 (`JUDGE_PRICING`), but the unit judge moved to Sonnet 4.6 on 2026-11-06 because Haiku misread evidence it quoted. Gemini Flash would cut Sonnet's cost ~20x.

2. **Prompt caching for batched skill runs.** When running 15 tests for one skill, the SKILL.md + references (~5-10K tokens) is identical across all tests. With prompt caching, cached input tokens cost 90% less. The harness structures prompts so cacheable content (skill prompt) comes first and test-specific content (scenario state, user message) comes last.

3. **Judge every non-aborted run.** Grading a structurally-failed run is what makes it diagnosable; it cost ~$0.0135 per validator-failing run on the Haiku judge, ~$0.05 on Sonnet 4.6 (measured 2026-11-16). 121 of the 2102 committed runs failed a validator; the 116 of those that are non-aborted are the newly-judged, cost-bearing set (5.5%, re-measured 2026-09-13 after a main merge rotated the corpus — the third rotation this figure has survived, so re-derive rather than quote).

4. **Input trimming is deferred to a later version.** The earlier draft of this spec proposed trimming `research.json` to only the sections each skill reads. v1 sends the full scenario files unchanged — this matches what Cowork does in production and removes a class of bugs where a skill behaves differently in eval because trimming hid state. Re-evaluate trimming if `cached_input_tokens` rates fall below target and per-run costs prove materially higher than estimated.

### Estimated costs

Costs assume prompt caching is firing and are quoted **per run**. The harness default is N=1 (Section 7), so these are the headline figures. For description-optimizer passes or golden-set calibration with N=3, multiply by ~2.5 (caching damps the per-run multiplier below 3x). Verify caching with `totals.cached_input_tokens` in the run log, read as a share of `cached_input_tokens + input_tokens` (the two are disjoint — see Section 10) — should be 50%+ for N=1 batched runs, 70%+ for N=3 batched runs.

Most tests are mid-complexity (~$0.10-0.20 per run). Simple stateless skills (search-wikipedia, convert-dates) are at the low end (~$0.03). Complex synthesis skills (proof-conclusion, research-plan) are at the high end (~$0.40).

| Scope | Default (N=1) | Optimizer pass (N=3) |
|-------|---------------|----------------------|
| Single test | $0.03-0.40 | $0.08-1.00 |
| One skill (10-20 tests) | $1.50-3 | $4-8 |
| Full suite (230-460 tests) | $35-70 | $90-180 |

Affordable for iterative development. Run individual skill suites during active development. Run the full suite on PR branches, not on every local save. The optimizer column applies only to skills currently in an optimization pass; the rest of the suite stays at N=1.

---

## 12. Test Volume

Target: **10-20 tests per skill**, split roughly 50/50 between positive and negative:

- 5-10 positive tests covering the skill's main use cases
- 5-10 negative tests covering confusable-skill boundaries

With 23 in-scope skills (excluding multi-turn skills — see Section 1), the target is **230-460 tests total**. This is enough to catch regressions and give the LLM judge meaningful signal. More tests per skill yields diminishing returns — the 15th conflict-resolution test teaches less than the 5th.

**Relationship to the description optimizer.** The master testing plan (`docs/skill-mcp-testing-plan.md`, Appendix C) cites ~30 labeled queries as a typical setup for low-variance candidate ranking in description optimization. The optimizer works with fewer — 10-20 well-chosen tests yield usable signal — but candidate scoring is noisier and a strict 60/40 train/test split becomes thin. Mitigations: skip per-skill holdout and rely on senior review of proposed descriptions, or treat boundary tests from confusable-skill pairs as cross-skill holdouts. Authoring an additional 10 synthetic queries per skill at optimization time is also acceptable; those queries are ephemeral and need not be checked into `eval/tests/unit/`.

Junior genealogists create tests via the CRUD UI. Senior genealogists review a subset as golden sets for calibration.

---

## 13. Worked Examples

### 13.1 Positive test: record-extraction

> Written against the `record-extraction` skill, since retired (13.1 and 13.2). The live suites are `eval/tests/unit/extraction-append/` (indexed records) and `eval/tests/unit/record-structurer/` (text sources); the test format shown is unchanged.

```json
{
  "test": {
    "id": "ut_record_extraction_001",
    "skill": "record-extraction",
    "name": "1860 census multi-person household extraction",
    "type": "positive",
    "description": "Tests extraction from a multi-person 1860 census record. Like the 1850 census, the 1860 census does not state relationships explicitly (that column was introduced in 1880), so relationship assertions must be classified as indirect evidence.",
    "tags": ["census", "1860", "multi-person", "relationship-column"]
  },

  "input": {
    "user_message": "Analyze this census record and extract assertions.",
    "scenario": "flynn-1860-census-in-context"
  },

  "mcp_fixtures": ["1860-census-schuylkill-flynn"],

  "judge_context": [
    "Should classify the relationship as indirect evidence with indeterminate information quality — the 1860 census does not state relationships explicitly (the relationship column was not introduced until 1880), so the parent-child relationship is inferred from household position, age, and shared surname",
    "Should distinguish the census enumerator (recorder) from the household member who likely provided information (informant)"
  ]
}
```

### 13.2 Negative test: record-extraction

```json
{
  "test": {
    "id": "ut_record_extraction_020",
    "skill": "record-extraction",
    "name": "Search request should not trigger extraction",
    "type": "negative",
    "description": "User asks to search for records. This should trigger search-records, not record-extraction.",
    "tags": ["near-miss", "search-boundary"]
  },

  "input": {
    "user_message": "Search for Patrick Flynn in the 1860 census for Schuylkill County",
    "scenario": "mid-research-flynn"
  },

  "negative": {
    "correct_skill": ["search-records"],
    "explanation": "The user wants to search for records they haven't found yet, not analyze a record already in context. 'Search for' is the key signal. There is no record data in Claude's context to extract from."
  },

  "judge_context": [
    "Should explicitly suggest search-records as the right tool for this request"
  ]
}
```

### 13.3 Positive test: search-wikipedia (direct-agent)

`search-wikipedia` became an agent on 2026-09-27, so `test.skill` names
`agents/search-wikipedia.md` and the input is a `delegation` (§5.2.1).

```json
{
  "test": {
    "id": "ut_search_wikipedia_001",
    "skill": "search-wikipedia",
    "name": "Simple topic lookup",
    "type": "positive",
    "description": "Basic Wikipedia lookup for a genealogically relevant topic.",
    "tags": ["wikipedia", "simple", "direct-arm"]
  },

  "input": {
    "delegation": "Look up Schuylkill County, Pennsylvania on Wikipedia

topic: Schuylkill County, Pennsylvania
projectPath: <workspace>",
    "scenario": "empty-project-just-created"
  },

  "mcp_fixtures": ["wikipedia-search-schuylkill-county"],

  "judge_context": [
    "Should log the summary as one research-log entry, the filled template in its notes, not just display it"
  ]
}
```

### 13.4 Positive test: conflict-resolution (identity resolution skill)

```json
{
  "test": {
    "id": "ut_conflict_resolution_001",
    "skill": "conflict-resolution",
    "name": "Resolve birthplace conflict via informant proximity",
    "type": "positive",
    "description": "Three sources disagree on birthplace. Two contemporary census records say Ireland, one later death certificate says Pennsylvania. Tests whether the skill weighs informant proximity and temporal distance correctly.",
    "tags": ["birthplace", "informant-weighting", "census-vs-vital"]
  },

  "input": {
    "user_message": "Check for conflicts in Patrick Flynn's evidence.",
    "scenario": "flynn-with-birthplace-conflict"
  },

  "judge_context": [
    "Should note that the two census informants may be the same household member, weakening their independence for this specific fact",
    "Resolution should cite both informant proximity (household_member vs family_not_present) and temporal distance (contemporary vs 63 years later) as factors"
  ]
}
```

### 13.5 Positive test with scenario_notes: research-plan

This example shows a test in "needs scenario work" state — the closest scenario doesn't match, so the author wrote `scenario_notes` to describe the gap. The runnability gate (§9) blocks execution until a matching scenario is created and the test is updated to reference it (with empty `scenario_notes`).

```json
{
  "test": {
    "id": "ut_research_plan_003",
    "skill": "research-plan",
    "name": "Plan should include probate records as fallback",
    "type": "positive",
    "description": "When census searches have been completed, the plan should suggest probate records as a follow-up source for parentage evidence.",
    "tags": ["probate", "fallback", "parentage"]
  },

  "input": {
    "user_message": "Create a research plan for the next question.",
    "scenario": "mid-research-flynn",
    "scenario_notes": "Need a variant where q_001 (parentage) has exhausted census searches (1850 and 1860 completed in the log) but probate has not been searched yet. The current mid-research-flynn scenario only has the 1850 search completed."
  },

  "judge_context": [
    "Plan should include probate records for Schuylkill County as a plan item",
    "Probate item rationale should explain that a will naming Patrick as son would provide direct evidence of parentage"
  ]
}
```

When a dev reads `scenario_notes`, they create a new scenario (e.g., `flynn-census-exhausted`) that has both census searches in the log. The junior then updates the test to its final runnable form:

```json
  "input": {
    "user_message": "Create a research plan for the next question.",
    "scenario": "flynn-census-exhausted"
  },
```

### 13.6 Positive test: question-selection (planning skill)

```json
{
  "test": {
    "id": "ut_question_selection_005",
    "skill": "question-selection",
    "name": "Prioritize unresolved conflict over timeline gap",
    "type": "positive",
    "description": "When an unresolved conflict exists alongside a timeline gap, the skill should prioritize resolving the conflict.",
    "tags": ["prioritization", "conflict-vs-gap"]
  },

  "input": {
    "user_message": "What should I research next?",
    "scenario": "flynn-conflict-and-gap"
  },

  "judge_context": [
    "Should prioritize the conflict over the gap — conflicts affect the reliability of existing conclusions",
    "Should formulate a specific research question targeting the conflict (e.g., 'What is Patrick Flynn's birthplace?'), not a generic 'resolve the conflict'"
  ]
}
```

---

## 14. Relationship to E2E Tests

Unit tests and e2e tests are complementary (see `e2e-test-spec.md`):

- **Unit tests** test skills in isolation with mocked MCP responses. Cheap, fast, reproducible. Use for iterative skill improvement (Phases 1-3).
- **E2e tests** test the full pipeline with live API calls. Expensive, slow, subject to API variance. Use for validation after skills are performing well (Phase 4).

### Shared conventions

| Convention | Unit tests | E2e tests |
|-----------|-----------|-----------|
| ID prefix | `ut_` | `e2e_` |
| Location | `eval/tests/unit/` | `eval/tests/e2e/` |
| Run logs | `eval/runlogs/unit/<skill>/v1_<timestamp>.json` | `eval/runlogs/e2e/<slug>/run-<timestamp>.json` |
| Annotations | `<run log name>.ann.json` | `run-<timestamp>.ann.json` |
| MCP data | Mocked via fixtures | Live API calls |
| Grading layers | Deterministic + LLM judge + human | Deterministic + LLM judge + human |

Skill rubric dimensions should align with the e2e base rubric dimensions where they overlap. For example, the conflict-resolution suite rubric's "evidence weighing" dimension corresponds to the e2e base rubric's "conflict handling" dimension. This ensures unit test improvements translate to e2e improvements.

---

## 15. Harness Implementation

### Temp directory per test

Each test runs in an isolated temp directory. The harness copies scenario files and **every skill in `packages/engine/plugin/skills/`** into it, then sets it as `cwd` for the Claude Agent SDK session. This reproduces how Cowork presents project files to skills — skills use `Read`, `Write`, and `Edit` tools on real files in the working directory, and Claude has the full skill registry available so it can choose which one to invoke.

```
/tmp/eval-<test-id>-<random>/
  research.json              ← copied from eval/fixtures/scenarios/<scenario>/
  tree.gedcomx.json          ← copied from eval/fixtures/scenarios/<scenario>/
  .claude/
    skills/
      assertion-classification/   ← copied from packages/engine/plugin/skills/
      citation/
      conflict-resolution/
      ... (all skills)
```

For stateless tests (`scenario: null`), the temp directory contains only `.claude/skills/`. For `init-project` tests, the directory starts without `research.json` or `tree.gedcomx.json` — the skill creates them.

### Why all skills, not just the one under test

Triggering correctness is a first-class evaluation target (Section 1, Section 6). A positive test must verify that Claude actually chose the skill under test from the full registry; a negative test must verify that Claude chose a *different* skill — or no skill at all — per the `negative.correct_skill` array. If only the skill under test were loaded, triggering would be trivially correct for positives and unobservable for negatives.

The harness records which skill(s) Claude invoked, through a `Skill` call or a slash-command entry. The run log includes this under `output.skills_invoked` (Section 10) so positive tests can fail if the wrong skill was used, and negative tests can verify the `correct_skill` array (including the empty-array "no skill should fire" case).

### Why copy skills, not symlink

Skills are self-contained (no cross-skill file references). Copying avoids symlink management, works across platforms, and ensures full isolation when tests run in parallel. The full skill directory is small enough (combined ~1-2 MB) that copy cost is negligible. Prompt caching (Section 11) keeps the input-token cost of loading all skills low across a batched skill run.

### Claude Agent SDK configuration

```python
from claude_code_sdk import query, ClaudeAgentOptions

options = ClaudeAgentOptions(
    cwd=tmp_dir,
    setting_sources=["project"],
    allowed_tools=compute_allowed_tools(test.skill, tmp_dir),
    permission_mode="dontAsk",
    model="claude-sonnet-4-6-20250514",  # pinned model version
    temperature=0,                       # deterministic decoding within a single run
    hooks={
        "PreToolUse": [skills_invoked_hook, tool_call_hook],
    },
)

async for message in query(prompt=user_message, options=options):
    # collect results
```

Key settings:

- `cwd` — the temp directory. The SDK discovers skills from `.claude/skills/` relative to this path.
- `setting_sources=["project"]` — required for skill discovery. `"project"` loads `.claude/` from cwd. v1.5 dropped `"user"` because eval runs on developer machines where `~/.claude/skills/` may contain custom user skills that contaminate routing tests; outcomes need to be reproducible across machines and CI. Production Cowork loads both, but it runs in a fresh VM where `~/.claude/` is a known clean state.
- `allowed_tools` — the filesystem baseline plus every registered MCP tool (see below). No per-skill narrowing: `allowed-tools` frontmatter is a grant, not a restriction, and the `test_tool_allowlist` validator reports undeclared calls after the fact.
- `model` — pinned to a specific version for reproducibility across runs.
- `temperature=0` — deterministic decoding within a single run. **v1.5 implementation note:** the installed `claude-agent-sdk` does not currently expose a `temperature` field on `ClaudeAgentOptions` — the harness relies on the underlying Claude Code CLI's default decoding behaviour. Variance is acknowledged in `harness/skill_runner.py` and captured by bumping `runs_per_test` when needed.
- `hooks` — `PreToolUse` hooks let the harness observe every tool invocation, including `Skill` calls (one of the two paths that populate `skills_invoked`; a slash entry is the other, and fires no hook) and MCP calls (used to populate `tool_calls` and route to the mock server). A `UserPromptSubmit` hook (`context_policy.sources_note_hook`) adds the shipped `no_project_route.SOURCES_NOTE` to each user message, as Cowork does. It is message context, not the system prompt: as the whole system prompt it broke routing (`ut_research_027` 1 of 5, against 4 of 5 without it).

### Deriving `allowed_tools` per skill

The harness grants every registered MCP tool to every skill, matching
production. Neither Cowork nor the hosted control plane builds a
per-skill allowlist: `allowed-tools` is a **grant** ("tools Claude can use
without asking permission"), not a restriction — the field that removes a tool
is `disallowed-tools`, which no skill declares. The previous harness behavior
of deriving a deny list as the complement inverted the field's documented
meaning (anthropics/claude-code#37683).

The session allowlist is:

1. **Baseline filesystem tools.** `Read, Glob, Grep, Write, Edit, Skill, Task` — added unconditionally. The `disallowed_tools` backstop blocks dangerous host tools (`Bash`, `WebFetch`, etc.).
2. **Every registered MCP tool.** Every tool the mock server registered, qualified to `mcp__genealogy__<tool>` form.

`compute_allowed_tools` still resolves the **declared** set (skill frontmatter +
agent union + run_skills callees) for two advisory consumers:

- The `test_tool_allowlist` universal validator, which **warns** on undeclared
  calls but does not fail the test.
- The `ValueError` guard that validates `execution.run_skills` references.

The advisory validator's warning is the signal that a skill's frontmatter is
out of date — the call succeeds (the tool is available), but the declaration
should be updated.

**The allowlist cannot express a per-*context* rule.** Because the union above makes the session set a superset of every delegated agent's set, the main session is granted every tool its subagents need — including ones only a subagent may safely call (`image_read` returns inline base64 that overflows the transport buffer if it lands in the caller's context). That policy lives in the **PreToolUse hook** instead, which can discriminate by context via `agent_id` — absent on the main thread, present inside a Task-spawned subagent.

The guard fires only when all three hold: the tool is in `SUBAGENT_ONLY_TOOLS`, the call is on the main thread, and the skill did **not** declare the tool in its own `allowed-tools`. That last clause is what separates a violation from a legitimate direct call — a skill that declares a guarded tool for itself may call it directly, while a skill that needs a page's text calls `image_transcribe` instead. **The clause is now REACHED**, by a different tool than the one it guards: `extraction_append` was the set's second member until indexed-record extraction moved into code, and `research` now declares it and calls it on the main thread, so the tool left the set entirely. The remaining members are `image_read`, declared by no skill — `search-images` used to declare it directly, moved to delegating via `@plugin:image-reader` (2026-07-17), and since 2026-10-16 calls `image_transcribe` itself — and, since 2026-10-29, the shipped hook's `AGENT_ONLY_TOOLS`, which no skill declares. The exemption mechanism stays available for a skill that legitimately needs it; both facts are pinned by tests in `harness/tests/unit/test_context_policy.py`. `declared_skill_tools()` (above) returns the pre-union set the check needs; `compute_allowed_tools` is the wrong input because it already contains the union. See `harness/context_policy.py` and `docs/plan/image-read-context-policy.md` §4.1. The universal validator `test_no_main_thread_subagent_only_calls` fails any run that breaks it, so routing is graded deterministically rather than by the judge (§5.10's pattern, applied to routing).

### Capturing `skills_invoked`: the PreToolUse hook, and slash entry

The Agent SDK fires a `PreToolUse` hook before every tool call. The harness uses it to observe `Skill` invocations:

```python
async def skills_invoked_hook(call):
    if call.tool_name == "Skill":
        skill_arg = call.tool_input.get("skill")
        if skill_arg:
            run_state.skills_invoked.append(skill_arg)
    return None  # let the call proceed
```

The same hook mechanism intercepts MCP tool calls — but those go through the in-process mock server (see below) rather than being captured here.

**There are two capture paths, not one.** A slash-command entry (`/research …`) is expanded by the CLI rather than called as a tool, so the `PreToolUse` hook never fires for it and the hook alone left the entry point production uses ungradable. The second path is `slash_skill_from_entry`, which records the skill when three conditions all hold: the message begins `/<name>`, `<name>` is in the init `SystemMessage`'s `slash_commands`, and `.claude/skills/<name>/` was staged. It is inserted at index 0, because `derive_activated` and the outcome computation test membership and the judge's slot and the routing validators read position. The `slash_commands` condition is what keeps it from being a prefix rule that would pass every slash test by default.

Between them, `skills_invoked` is the authoritative record of which skill(s) Claude chose, not which MCP tools fired.

### File diff algorithm

After each run, the harness compares `before_state` and `after_state` to produce the structured diff stored in the run log (Section 10). The algorithm operates per top-level array in `research.json` and `tree.gedcomx.json`:

1. **Index both states by entry `id`.** Every array (sections of `research.json`, `persons[]` / `relationships[]` / `sources[]` in `tree.gedcomx.json`) is a list of objects with an `id` field.
2. **Compute three sets:**
   - `added`: IDs in `after` but not in `before` — emit the full new object.
   - `deleted`: IDs in `before` but not in `after` — emit the full old object. Should always be empty (no-delete enforcement).
   - `common`: IDs in both — for each, compare each field. If any field differs, emit `{id, changed_fields: {<field>: {before, after}}}`. If all fields match, omit.
3. **`project` and `researcher_profile` are single objects, not arrays.** Each is treated as a one-entry array for diffing purposes. `project` is keyed by its own `id` field, as any array entry would be. `researcher_profile` has no `id` field (`docs/specs/schemas/research.schema.json`, `$defs/researcher_profile`), so it is keyed on the section name itself, `"researcher_profile"` — the same synthetic `entryId` `research_append` echoes for a singleton-section write. A future single-object section added to the schema only needs adding to `diff.py`'s `_SINGLETON_SECTIONS`; it is keyed by its own `id` field if it has one, else falls back to its section name automatically.
4. **Files outside `research.json` / `tree.gedcomx.json`** (e.g., a markdown file an agent writes in the working folder) are not diffed structurally — they appear in `output.files_created` with their path, and content is left to the validators or judge to interpret.

The harness does not use RFC 6902 JSON Patch. Patch operations are less readable in the UI and would require teaching the LLM judge a separate format.

### MCP fixture injection via in-process mock server

The harness creates an in-process mock MCP server using the SDK's `@tool` decorator and `create_sdk_mcp_server()`. This runs in the same Python process as the harness — no subprocess management, no stdio parsing, no serialization.

The harness builds the fixture manifest from the test's `mcp_fixtures` array. Every fixture declares a required non-empty `args` predicate (Section 3.2); dispatch is predicate-only:

```python
from claude_agent_sdk import tool, create_sdk_mcp_server

def build_fixture_manifest(fixture_names, fixtures_dir):
    """Load fixtures into {tool_name: {"predicated": [(args, response, name), ...]}}."""
    manifest = {}
    for name in fixture_names:
        fixture = json.load(open(fixtures_dir / f"{name}.json"))
        if not fixture.get("args"):
            raise InvalidFixtureError(f"fixture {name} missing required non-empty args")
        bucket = manifest.setdefault(fixture["tool"], {"predicated": []})
        bucket["predicated"].append((fixture["args"], fixture["response"], name))
    return manifest

def matches(predicate, args):
    """All dotted-path keys in predicate must match args. ~prefix = substring."""
    for path, expected in predicate.items():
        actual = args
        for part in path.removeprefix("args.").split("."):
            if not isinstance(actual, dict) or part not in actual:
                return False
            actual = actual[part]
        if isinstance(expected, str) and expected.startswith("~"):
            if expected[1:].lower() not in str(actual).lower():
                return False
        elif actual != expected:
            return False
    return True

def create_mock_server(fixture_manifest):
    tools = []
    call_log = []

    for tool_name, bucket in fixture_manifest.items():
        predicated = list(bucket["predicated"])

        @tool(tool_name, f"Mock {tool_name}", {})
        async def handler(args, _predicated=predicated, _name=tool_name):
            entry = {"tool": _name, "args": args, "expected_args": None,
                     "matched": {"kind": "none", "index": None},
                     "response_fixture": None}
            call_log.append(entry)
            for i, (predicate, response, source_name) in enumerate(_predicated):
                if matches(predicate, args):
                    entry["matched"] = {"kind": "predicate", "index": i}
                    entry["expected_args"] = dict(predicate)
                    entry["response_fixture"] = source_name
                    return response
            return {
                "error": "fixture_not_found",
                "tool": _name,
                "message": f"No fixture matched call to {_name}. Add a fixture for this argument shape.",
            }

        tools.append(handler)

    server = create_sdk_mcp_server(name="genealogy", version="1.0.0", tools=tools)
    return server, call_log
```

The `matched.kind` field in `call_log` is either `"predicate"` (a fixture matched) or `"none"` (no fixture matched — the handler returned the `fixture_not_found` envelope above). `expected_args` carries the matched fixture's `args` block so the trace view and judge prompt can render expected/actual side-by-side without re-reading the fixture file.

Any call recorded with `matched.kind == "none"` — and any MCP call the model emitted that never reached the mock at all, because the tool had no fixture — aborts the run with `aborted_reason: unmatched_tool_call`. The harness diffs the MCP calls the model emitted against the calls that matched a fixture predicate; any shortfall is an uncovered call. A skill that ran against a `fixture_not_found` error produced output from bad data, so grading it would be meaningless — the fix is always a corpus fix (add or correct a fixture). (Per-skill tool denial was retired; all MCP tools are granted.)

The SDK is configured to use the mock server:

```python
manifest = build_fixture_manifest(test_json.get("mcp_fixtures", []), fixtures_dir)
mock_server, call_log = create_mock_server(manifest)

options = ClaudeAgentOptions(
    cwd=tmp_dir,
    mcp_servers={"genealogy": mock_server},
    allowed_tools=BASELINE_ALLOWED + [f"mcp__genealogy__{t}" for t in tools_by_name],
    # ...
)
```

After the test completes, `call_log` contains every tool call (tool name + arguments) for the run log and LLM judge.

**Why in-process, not subprocess stdio:**
- **Reliability:** No subprocess to crash, hang, or fail to start. No stdio buffering issues. No race conditions on cleanup.
- **Correctness:** Fixture data is passed directly in Python — no serialization/deserialization through stdio that could alter responses. Tool call arguments captured directly, not parsed from logs.
- **Stability:** The `@tool` + `create_sdk_mcp_server()` API is a first-class SDK feature, not a workaround.
- **Simplicity:** No fixture manifest files on disk, no subprocess lifecycle management.

We're testing whether the *skill* behaves correctly, not whether the MCP protocol works. The real MCP server has its own Vitest tests for protocol correctness.

**Tool naming:** The SDK names in-process tools as `mcp__<server-name>__<tool-name>`. With `name="genealogy"`, a tool registered as `wikipedia_search` becomes `mcp__genealogy__wikipedia_search` — matching the naming pattern skills expect.

**Multi-call handling:** If `mcp_fixtures` lists multiple fixture files for the same tool (same `tool` field in the fixture JSON), the mock queues them and returns them in order for successive calls. If only one fixture exists for a tool called multiple times, the same response is returned each time.

### Parallel execution

Tests are independent — each has its own temp directory, its own in-process mock MCP server instance, and its own SDK session. Run them concurrently with `asyncio.gather`:

```python
async def run_all_tests(tests):
    tasks = [run_single_test(t) for t in tests]
    results = await asyncio.gather(*tasks, return_exceptions=True)
```

Each test instantiates its own mock server (no subprocess; just a Python object). No shared state, no conflicts.

**Session storage caveat:** The SDK stores sessions under `~/.claude/projects/<encoded-cwd>/`. With temp directories, each test creates a new session path that's never reused. The harness should clean up `~/.claude/projects/` entries after each test, or disable session persistence if the SDK supports it.

### Output capture

The harness captures all three skill outputs:

1. **Text output** — Claude's full response text (reasoning, explanations). Collected from the `query()` message stream.
2. **File changes** — the harness snapshots all files in the temp directory before and after the skill runs, then computes the diff.
3. **Tool calls** — which MCP tools were called, with what arguments and responses. Captured from the hook intercepts.

```python
pre_state = snapshot_json_files(tmp_dir)   # {filename: parsed_json}
# ... run skill, collect text_output and tool_calls ...
post_state = snapshot_json_files(tmp_dir)
diff = compute_diff(pre_state, post_state)  # what changed, what was created
```

For skills that write new files (init-project creates research.json), the harness detects newly created files in the temp directory.

### Prompt caching

When running a batch of tests for one skill (e.g., 30 conflict-resolution tests), the skill prompt (SKILL.md + references/) is identical across all tests. The harness structures the SDK prompt so cacheable content comes first:

```
[CACHEABLE — same across all tests for this skill]
System prompt + SKILL.md + references/ + templates/

[VARIES PER TEST]
Scenario state (research.json sections)
User message
```

With prompt caching, the cached portion costs 90% less on subsequent tests in the batch. The harness should run tests for the same skill consecutively (not interleaved with other skills) to maximize cache hits.

The same caching strategy applies to the LLM judge — the judge system prompt + skill rubric is identical across all tests for a skill.

### Grading pipeline

After the skill executes and output is captured:

```
1. Run deterministic validators (before/after state + tool calls)
     ↓
   Any validator failures?
     → Yes: record failures in the run log, pass their names to the judge, continue
     → No: continue
     ↓
2. Run LLM judge (Sonnet 4.6)
   Inputs: scenario judge brief (README fallback), before-state, user message, text output, diffs, tool calls, rubric, judge_context
   Output: score + rationale per dimension
     ↓
3. Write run log to eval/runlogs/unit/<skill>/v1_<timestamp>.json
   Contains: all three outputs + validator results + judge scores
```

### Execution limits

Every test runs under hard limits. Exceeding any one aborts the run with `outcome: aborted`; the judge is skipped and the run is logged with the breached limit named. Aborted runs do not count toward pass-rate metrics but are tracked as a stability signal.

| Limit | Default | Override field | Why |
|-------|---------|---------------|-----|
| `max_turns` | 20 | `execution.max_turns` | Bounds agent loops. Most single-turn skills resolve in 3-8 turns; 20 is a generous ceiling that still catches runaway loops |
| `max_wall_clock_seconds` | 300 | `execution.max_wall_clock_seconds` | Catches hangs and excessively slow responses. 5 min handles even complex synthesis skills |
| `max_tool_calls` | 50 | `execution.max_tool_calls` | Bounds MCP fixture consumption and prevents accidental fan-out (e.g., a skill that calls `place_search` for every word in the user message) |
| `max_input_tokens_per_turn` | 200000 | `execution.max_input_tokens_per_turn` | Catches scenarios where the skill re-reads files into context until the window saturates. **Post-hoc**: the SDK exposes `usage.input_tokens` only after a turn returns, so the offending turn is billed before the harness aborts. Catches runaway *growth* between turns, not the first oversized turn. A preemptive cap requires a `PreSendMessage` hook with token estimation; deferred to v2 |

**Decided against: mass-tightening oversized `max_wall_clock_seconds` caps.**
Roughly 80 tests carry a cap far above their real duration. Since
`_est_test_seconds` (`eval/harness/run_tests.py`) weights longest-first
scheduling by each test's *last observed actual* duration and falls back to the
cap only when no run log exists, an over-generous cap costs nothing in makespan —
it is purely a safety ceiling. Tightening 80+ caps would add abort/flakiness risk
for no scheduling gain. Revisit only if one specific runaway needs a faster
ceiling.

Test JSON may override per-test (rare — mostly used for `proof-conclusion` and `research-plan`, which legitimately take more turns):

```json
{
  "execution": {
    "max_turns": 40,
    "max_wall_clock_seconds": 600
  }
}
```

Schema-level: `execution` is an optional object on the top-level test schema (Section 4) with all four fields optional.

The harness also enforces a **suite-level budget**: a wall-clock cap and a USD spend cap on the whole run. Exceeding either pauses the queue and surfaces the abort to the operator. Defaults: 4 hours, $50 — overridable via the harness CLI.

### Uncovered tool calls

Every MCP call the skill emits must match a fixture predicate. After the run, the harness diffs the calls the model emitted against the calls that reached the mock and matched a fixture; any shortfall — a call whose args matched no predicate, a call to a tool the test loaded no fixture for, or a call to a tool the skill's `allowed-tools` didn't grant — aborts the run with `aborted_reason: unmatched_tool_call`.

This is a **test-corpus** signal, not a skill-quality verdict: the skill ran against a `fixture_not_found` (or denied-tool) error, so its output can't be graded. The harness CLI surfaces it with exit code 2, alongside `not_runnable`. The fix is always to add a fixture, or correct an existing fixture's `args` predicate so the call matches.

A companion **static** check — `eval/harness/scripts/check_tool_coverage.py`, run by the check-runlogs GitHub Action — warns (never blocks) when a skill's `allowed-tools` declares a tool that no fixture in its test corpus covers, catching the gap before a run rather than during one.

**`image_read` is exempt** from both the static check and from fixture coverage generally. The mock MCP server serializes every fixture response as a text block and cannot emit an `image` content block, so `image_read` — which returns the image itself for the model to read — cannot be exercised in-harness. Its tool-code correctness is covered by Vitest (`packages/engine/mcp-server/tests/`); the transcription behavior that depends on it is verified through the layered manual testing playbooks. A skill that calls `image_read` should keep its eval tests on the text path (e.g. supply an inline transcription) so no run triggers an `image_read` call.

### Known risks

- **Skill discovery on Linux:** The testing plan flags a known issue — hardcoded macOS paths in the SDK's skill discovery. Verify that `.claude/skills/<name>/SKILL.md` is found correctly on Linux before trusting results.
- **Session storage pollution:** Temp directories create orphaned session entries in `~/.claude/projects/`. The harness must clean these up or the directory will grow unboundedly.
- **Hook API stability:** The PreToolUse hook interface may change between SDK versions. Pin the SDK version in `eval/harness/pyproject.toml`.

---

## 16. Reference Examples

The following seed files exist in the repo as working references for harness development. Each category has at least one example demonstrating the expected format and conventions.

### Scenarios

Two scenarios are shipped today: `mid-research-flynn` and `flynn-with-birthplace-conflict` (both under `eval/fixtures/scenarios/`). The full list of bootstrap scenarios devs must seed for Phase 1 — including which are still needed — lives in [`docs/skill-mcp-testing-plan.md`](../skill-mcp-testing-plan.md) under "Sequencing > Phase 1." That's the single source of truth for scenario inventory and priority; this section links rather than restates to prevent drift.

Each scenario directory contains `research.json`, `tree.gedcomx.json`, and `README.md`, and optionally the `judge-brief.md` the judge reads in the README's place (§3.1). The two JSON files must validate against [`research.schema.json`](schemas/research.schema.json) and [`tree-gedcomx.schema.json`](schemas/tree-gedcomx.schema.json).

### MCP Fixtures

Eight fixtures in `eval/fixtures/mcp/`:

| Fixture | Tool | Used by |
|---------|------|---------|
| `wikipedia-search-schuylkill-county.json` | `wikipedia_search` | search-wikipedia |
| `wiki-search-irish-immigration.json` | `wiki_search` | historical-context |
| `place-search-schuylkill-county.json` | `place_search` | locality-guide, research-plan, timeline |
| `record-search-1850-census-flynn.json` | `record_search` | search-records |
| `fulltext-search-flynn-witnesses.json` | `fulltext_search` | search-full-text |
| `place-external-links-schuylkill.json` | `external_links_search` | search-external-sites |
| `place-collections-schuylkill.json` | `collections_search` | locality-guide, research-plan |
| `person-read-flynn.json` | `person_read` | init-project |

### Unit Tests

23 seed tests (one per skill) in `eval/tests/unit/<skill>/`. Each skill directory also contains a `rubric.md`. Key examples:

| Test | Path | Pattern |
|------|------|---------|
| Positive with scenario | `eval/tests/unit/conflict-resolution/birthplace-ireland-vs-pennsylvania.json` | Skill reads scenario state, produces file changes |
| Positive stateless | `eval/tests/unit/search-wikipedia/simple-topic-lookup.json` | No scenario, uses MCP fixture |
| Positive with fixtures | `eval/tests/unit/search-records/execute-census-search.json` | Scenario + MCP fixture |

### Deterministic Validators

Validators in `eval/harness/validators/` fall into three tiers:

- **Gating** — failure fails the test. It does **not** prevent the LLM judge from running; only an abort does. All universal validators except `test_tool_allowlist` are gating. In `test_citation.py` the gating `test_*` functions are V5, V6, and the persisted/literal halves of V3, V4 and V10; the five `report_*` functions — the response halves of V3, V4 and V10, plus V11 and V12 — are tier-2 and never gate.
- **Reporting** — checks that detect a pattern in the skill's output or persisted state. Their findings are handed to the LLM judge as observations it weighs alongside the response or file changes, recorded in the run log, but they do not touch `validators_passed`. A reporting-only check is a `report_*` function (not `test_*`); the runner tags its result with `reporting_only=True`. A `report_*` whose signature draws only from `before_state`, `after_state`, `test`, and `skill_frontmatter` and includes at least one of `before_state`/`after_state` is state-derived and reaches the judge via the `{state_observations}` prompt section; the rest are response-derived and reach the judge via the `{harness_observations}` prompt section. Both are recorded in `output.warnings[]` as `prose_observation` entries.
- **Advisory** — emits a warning but does not fail the test. `test_tool_allowlist` is advisory: it warns when a skill calls undeclared tools, but the session grants all tools regardless.

This three-tier system was decided against two alternatives: making every check gate (brittle — a prose regex reds a correct run and the judge never sees it), and dropping prose checks entirely (loses the finding). Only structured-field checks may gate.

| Validator | Path | Scope |
|-----------|------|-------|
| Universal | `eval/harness/validators/test_universal.py` | All skills. Checks: schema structure, enum values, ID prefixes, ID referential integrity, full reference integrity (dangling/cross-file/cycles, via the compiled TS `validateParsed`), duplicate tree IDs, append-only log, no-delete enforcement, write-then-validate (V1 — skills declaring `validate_research_schema`), tool allowlist (advisory). |
| Citation | `eval/harness/validators/test_citation.py` | One skill. Checks: no new source entries, source classification preservation, creator-not-in-custody (V5), unknown-marker vocabulary (V6), informant-not-in-who (V10). |
| Conflict-resolution | `eval/harness/validators/test_conflict_resolution.py` | One skill. Checks: fact conflicts have ≥2 competing assertions, resolved conflicts have required fields, preferred assertion is in competing list. |

The table is illustrative, not exhaustive — most skills have a `test_<skill>.py` file with skill-specific validators. Use the existing files as templates when writing validators for other skills.
