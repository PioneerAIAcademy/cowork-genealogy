# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

It holds the rules a correct change follows. [DEVELOPMENT.md](./DEVELOPMENT.md) holds the
build, test and deploy recipes. [docs/architecture.md](./docs/architecture.md) is the map:
what the pieces are, where a change lands, and what nothing checks. On conflict, this file
wins.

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
no test server, and only the lead deploys to it. So everyone tests their own branch, in
their own Claude account, before it reaches anyone else: a tool through the branch's
`.mcpb` in Claude Desktop, with the connector switched off meanwhile, and a skill through
the branch's plugin zip. A tool change is written once in `src/`, and the `.mcpb` and the
server both run it. Only what exists on the connector alone, such as connector sign-in, is
first tried on the live server, so the lead backs up before every deploy, undoes a bad one
by redeploying the previous commit, and deploys nothing during the demo or its rehearsals.
Recipes: [DEVELOPMENT.md](./DEVELOPMENT.md), "Testing a change before it reaches anyone".

## Architecture you must understand before changing anything

Code that needs the network runs on the host, as an MCP tool. Code that ships in a skill
runs wherever Claude runs the skill, which may be a sandbox with no reliable network
egress (ADR-0001). So a skill is instructions, plus at most stdlib-only Python that calls
nothing. When adding a feature, ask: "Does this need the network?" If yes, it is an MCP
tool. If no, it can be skill prose.

### External service dependencies

Several tools call hosted services rather than public APIs:

- `wiki_search`, `wiki_read` and `wiki_place_page` call the hosted `wiki-query-api` (a
  FastAPI server in a sibling repo): `POST /search` for retrieval, `GET /page/{title}` for
  one page. The crawled wiki corpus lives on that server.
- `place_population` calls the hosted Pop Stats API.
- `same_person` and `source_screen` call the matcher service when `config.json`'s
  `matcher` is `service`, and FamilySearch's matcher otherwise
  (`docs/specs/matcher-shim-spec.md`).

The tool code is HTTP-only for all of these and imports no Python from them.

**The defaults are a developer's personal host, and it is publicly reachable.**
`DEFAULT_WIKI_API_URL` in `src/auth/config.ts` and `DEFAULT_POP_STATS_URL` in
`src/tools/place-population.ts` both point at a `*.ts.net` host served to the public
internet through Tailscale Funnel, so every install reaches it. Never describe it as
private, undeployed or unreachable, in a README, a known-limits list or a review. The
ingress is recorded in `scripts/tailscale-services.sh`: the Funnel mappings, the loopback
ports and systemd units behind them, and `check` to probe all of it. The mappings
themselves live in tailscaled's state on that one host, so that script is the only copy
in source. A `dig` returning a `100.64.0.0/10` address is the tailnet-internal answer and
says nothing about public reach. The connector's tool server can be pointed elsewhere with
`WIKI_API_URL` and `POP_STATS_URL`; every installed `.mcpb` uses the compiled-in
defaults. When one of those calls fails, the model gets an actionable error and then
quietly gives a thinner answer. That is ordinary intermittent availability.

## Repository layout

- `packages/engine/mcp-server/` — the MCP server. Compiles to `build/`; the `.mcpb` is
  built from it. Not a pnpm workspace member: both shipped artifacts install from its
  `package-lock.json` with `npm ci --omit=dev`, so that lockfile stays npm's.
- `packages/engine/plugin/` — the skills-only plugin: `.claude-plugin/plugin.json` and
  `skills/<name>/SKILL.md`. Nothing else ships in it (`skills-plugin.test.ts`).
- `apps/server/proto/` — the malachi stack: the web tier (connector sign-in), the tool
  server's image, the SQL migrations and the malachi scripts. `make server-test` runs its
  tests; `make malachi-*` runs it.
- `eval/` — the lite e2e runner, its fixtures and run logs, and the comparison round.
  Conventions: `eval/CLAUDE.md`.
- `small-and-simple/` — single-purpose functions (a few FamilySearch calls and an LLM call
  each) for FamilySearch to run inside its own Node server. Independent of everything
  else: its own `package.json` and lockfile, it imports nothing from `packages/`, and its
  CI job is `small-and-simple.yml`. It re-implements engine pieces (user agent, retry,
  image fetch) on purpose, so "Code reuse" below does not apply across that line. Its
  README owns the contract each solution follows.
- `scripts/` — build scripts for the shipped artifacts, the git hooks and the Tailscale
  record.
- `packages/engine/mcp-server/dev/` — developer-only scripts: `try-*.ts` smoke scripts
  that call one tool against live APIs, the transport smokes and their call list
  (`dev/smoke-calls.ts`), and `probe-*`/`explore-*` scripts that record the live-API
  evidence behind a spec. Not shipped. Internal and developer scripts go here, never in
  `packages/engine/mcp-server/scripts/`.
- `releases/` — build output. Gitignored except for `.gitkeep`.
- `docs/specs/` — finalized specs, the source of truth an implementation is checked
  against. A live tool has a live spec. A spec states the fact, never a ticket number.
- `docs/plan/` — implementation plans for work that is **not yet built**, and nothing
  else. An architecture note, a status log, a measurement or a spec is not a plan. Update
  a plan's `**Status:**` line when the work lands, and delete the plan once it ships; fold
  any rationale worth keeping into the spec.
- `docs/testing-guides/` — the two setup paths no automated check reaches
  (`oauth-tool-testing-guide.md`, `mcpb-install-testing-guide.md`). Do not add a per-tool
  testing guide: a tool is verified by its tests, its `dev/try-*.ts` script and the
  transport smokes.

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

## Tools and skills

`docs/catalog.md` is the user-facing catalog of tools and skills. This file covers how to
change them.

Tool implementations live in `packages/engine/mcp-server/src/tools/`. Their schemas are
listed in `src/tool-schemas.ts`: `everyToolSchema` holds every tool, and `allToolSchemas`
is it minus `HIDDEN_TOOLS`, the list every surface advertises and `manifest.json` must
equal. `src/server.ts` (`createServer(principal)`) imports that list, refuses a hidden
tool as unknown, and dispatches every other call. The entrypoints only connect a transport:

- `src/index.ts` — stdio, the `.mcpb`. Binds the `LOCAL` principal.
- `src/http.ts` — Streamable HTTP, the connector. Each request's bearer token is looked up
  by its sha256 in Postgres's `connector_tokens`; the principal carries the user's id and
  decrypted FamilySearch token. A refusal is a 401 with `WWW-Authenticate`. Never `LOCAL`.

Per-tool contracts are `docs/specs/<tool>-tool-spec.md`. No tool takes a project, keeps
one or writes one.

### MCP server tools

To add a tool: write it in `src/tools/`, add its schema to `everyToolSchema`, its dispatch
to `src/server.ts`, its name to `manifest.json`'s `tools`, and a row to
`dev/smoke-calls.ts`. `tests/packaging/manifest.test.ts` fails when the manifest and the
registry drift, and `smoke-plan-coverage.test.ts` when a tool has no smoke row. A new
tool's dispatch goes in `server.ts`, never in an entrypoint. The full site list:
[DEVELOPMENT.md](./DEVELOPMENT.md), "How to add a new feature".

To hide a tool without deleting it, add its name to `HIDDEN_TOOLS` and take it out of
`manifest.json`, `docs/catalog.md`'s tables and count, and the lists pinned in
`manifest.test.ts` and `read-only-tools.test.ts`. Its code, tests, spec, dispatch arm,
`READ_ONLY` entry and smoke row stay. Restoring it is the same edits in reverse.

Use generic tool names with provider parameters when scaling, not one tool per provider:
`search({ provider: "familysearch", ... })`, not `familysearch_search`. This keeps the tool
count low and Claude's context window lean.

### Skills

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

### Auto-memory in the lite runner

The lite runner's session environment comes from `env_for_sdk` in
`eval/harness/harness/auth.py`, which sets `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` beside
`CLAUDE_CODE_FORK_SUBAGENT=0`. **The value is `"1"`, and its neighbour is `"0"`**: on
this variable a falsy value is not a weaker disable, it is `forced_on`, which overrides
even a settings-level `autoMemoryEnabled: false`. Copying the neighbour's value turns
memory on with every dict assertion still green, so
`eval/harness/tests/unit/test_auto_memory_off.py` captures the CLI's own system prompt
keylessly and pins both the binding and the polarity. A new SDK entrypoint sets this key
too.

## Auth architecture (`packages/engine/mcp-server/src/auth/`)

Every tool that calls a FamilySearch endpoint gets its token through this module. Do not
re-implement token plumbing. To see which tools those are,
`grep -rl getValidToken src/tools/ src/utils/`.

- **`getValidToken(principal)` (`refresh.ts`) is the single entry point.** It loads
  tokens, refreshes if expired, and throws an LLM-instruction error ("Call the login tool
  to authenticate.") when there is no valid session. **Every credential and per-user
  config read takes a `Principal`** (`src/auth/principal.ts`): `LOCAL` for the
  one-user-per-process `.mcpb`, a bearer for a connector request. A tool entry point that
  needs one takes it as its last parameter. Never route around this with a module-level or
  async-local default: that is the cross-user impersonation the parameter exists to
  prevent. A bearer never refreshes and never touches `~/.familysearch-mcp`
  (`tests/auth/principal.test.ts`).
- **The bundled `config/familysearch.json` is the sole source of the FamilySearch client
  ID.** No env-var fallback, no per-user override. A missing or corrupt file throws an
  installation-framed error.
- **Token file operations return `null` rather than throwing** on missing or corrupt input
  (`tokenManager.ts`), and `login.ts` returns a `LoginResult` rather than throwing. Keep
  new code in this module to that shape.
- **Stdlib `crypto` only** in `pkce.ts`.

### Secrets/config convention

1. **Bundled, shipped with the server:** `packages/engine/mcp-server/config/familysearch.json`
   holds the OAuth `clientId`. Committed, packaged into the `.mcpb`, read by
   `getClientId()`. To rotate, edit the file and re-ship.
2. **Per-user, on the user's machine:** `~/.familysearch-mcp/`, mode `0o600`.
   `tokens.json` holds the OAuth tokens from `login`; `config.json` holds per-user
   settings, read by `loadConfig(principal)`. Nothing in the server writes `config.json`:
   the user or the lite runner does. **Do not** add env-var fallbacks. New keys go on `AppConfig` in `src/types/auth.ts`. The `.mcpb` asks nothing
   at install (no `user_config` in `manifest.json`); do not add one without the lead's say.

The connector's tool server builds each request's config from its own environment
(`src/hosted-config-env.ts`): `WIKI_API_URL`, `POP_STATS_URL`, `WEB_PUBLIC_URL`,
`MATCHER_URL` and `MATCHER_API_KEY`.

| Field | Used by | Notes |
|-------|---------|-------|
| `wikiApiUrl` | `wiki_search`, `wiki_read`, `wiki_place_page` | Base URL of the `wiki-query-api`. Local dev: `"http://localhost:8000"`. Read by `getWikiApiUrl(principal)`; trailing slash stripped; defaults to `DEFAULT_WIKI_API_URL`. |
| `popStatsUrl` | `place_population` | Base URL of the Pop Stats API; defaults to `DEFAULT_POP_STATS_URL`. |
| `webPublicUrl` | `src/http.ts` start-up | The web tier's public origin, from `WEB_PUBLIC_URL`. Set to a non-loopback URL, the tool server refuses to start on the development token-encryption key. One that is not a plain http(s) URL with no `#`, `?`, credentials, backslash, space or control character refuses start-up. |
| `matcher` | `same_person`, `source_screen` | `"familysearch"` (the default) or `"service"`. Read by `getMatcherSettings(principal)`. Any other value throws; there is no fallback between them. |
| `matcherUrl` | as `matcher` | Required when `matcher` is `"service"`. Base URL of the matcher service (`POST /v1/score`). No default. |
| `matcherApiKey` | as `matcher` | Required when `matcher` is `"service"`. Never echoed; the run-log redactor (`eval/harness/harness/redact.py`) drops its value. |
| `treeFixture` | `person_ancestors`, `person_read`, `person_warnings` | Set by the lite runner only: a starting tree, inline, that those tools answer from instead of Family Tree. Read by `getTreeFixtureSetting(principal)`. The runner writes it into a settings folder of the run's own (`e2e-test-spec.md` §17.3). Ignored for a bearer. |
| `userTreeName` | every `user_tree_*` tool | Set by the lite runner only: the name of the run's own user tree, which those tools find and create instead of `AI Research`; the runner deletes it when the run ends. Read by `getUserTreeName(principal)`. Ignored for a bearer. |

Each `get*` helper throws an LLM-instruction error when a required field is missing,
telling Claude what to put in the file.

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

Every Python `read_text()`, `write_text()` and `open()` on a text file **must** pass
`encoding="utf-8"`, and so must every `subprocess.run`, `check_output`, `Popen`, `call`
and `check_call` in text mode (`text=`, `universal_newlines=` or `errors=`). A bare call
uses the platform default, cp1252 on Windows, and crashes with `UnicodeDecodeError` on the
em-dashes and smart quotes the skills, fixtures and run logs contain. That breaks the
Windows-based genealogist team. No exceptions: eval scripts, CI checks, skill scripts,
`apps/server/`, and test files alike, and even when the result goes straight to
`json.loads(...)`. Pass it as a keyword: the guard is an AST lint that requires
`encoding=` (`eval/harness/tests/unit/test_encoding_lint.py`). It parses rather than greps
because a grep is wrong both ways here: a per-line grep false-flags a call whose
`encoding=` sits on a later line, and a file-level grep misses a bare call inside a
multi-line one. For a vendored third-party script, apply the patch and record it under a
"Local divergences from upstream" note.

## Code reuse

Before writing new logic, check whether it exists. If it does, call it. If it is close,
extend it (add a parameter, widen the return type) rather than copy it. If you find
yourself pasting code from one tool into another, lift the shared piece into a module.

Where to look first (paths under `packages/engine/mcp-server/src/`):

- **`auth/`** — `getValidToken(principal)` is the only way to read a FamilySearch token.
  The same goes for PKCE, config loading and token storage.
- **`auth/config.ts`** — `loadConfig(principal)` and `getClientId()` are the single
  source for config. New keys go on `AppConfig` in `types/auth.ts`.
- **`types/`** — shared API response and tool I/O types. When a second tool touches the
  same upstream API, put the response shape here.
- **`constants.ts`** — `BROWSER_USER_AGENT`, the browser UA every FamilySearch call sends.
  FamilySearch sits behind Imperva, which 403s non-browser user agents. Import it; never
  hardcode the string.
- **`utils/http.ts`** — `fetchWithRetry()` is the standard external call: it retries 429,
  5xx, network errors and timeouts under a 10s budget with backoff and jitter, and returns
  the last response on exhaustion so the caller's `!response.ok` path still runs.
  `fetchWithTimeout()` is for the few sites that manage their own retry or need a longer
  timeout (`fs-image-fetch`, `match-engine`). Node's `fetch` never times out on its own.
  This file is the only one allowed to call the global `fetch`
  (`tests/packaging/no-bare-fetch.test.ts`). The default timeout is 30s; the budget covers
  headers **and** body, so size a raise for the whole transfer, from measured runs, not by
  guessing.
- **`utils/fs-fetch.ts`** — `fsFetch()` and `fsFetchWithTimeout()` call an authenticated
  FamilySearch endpoint: they call `getValidToken(principal)`, set the bearer, and
  delegate to the two above. On a 401 under `LOCAL` they re-read `tokens.json` once and
  retry if the token changed. They never refresh on a 401.
- **`utils/place-resolver.ts`** — between a `standardPlace` name and FamilySearch IDs:
  `resolveStandardPlace`, `standardPlaceToRepId`, `repIdToStandardPlace`,
  `standardPlaceToPlaceId`, `placeIdToRepIds`, `standardPlaceToCoords`, plus `withRetry`
  and `mapWithConcurrency`. A tool that takes a `standardPlace` resolves through it.
- **`utils/place-api.ts`** — the raw Places API fetchers: `searchPlace`, `getPlaceById`,
  `getPlaceByPrimaryId`, `getPlaceReps`, `getPlaceRepIds`, `getPlaceCandidateNames`,
  `getPlaceWikipediaUrl`, `extractPrimaryId`. A new tool needing one imports it here.
- **`utils/gedcomx-convert.ts`** — full GedcomX to simplified and back
  (`docs/specs/gedcomx-convert-spec.md`). Don't hand-map between the two.
- **`utils/search-helpers.ts`** — shared validators, output shaping and error parsing for
  the search tools; `parseUpstreamErrorBody` and `formatYearRange` among them.
  `collections-search.ts` exports `fetchAllCollections` and `filterByQuery`.

**No module outside `auth/` and the bundled-data and build-info readers imports `fs`**
(`tests/packaging/no-fs-outside-store.test.ts`): a tool that starts writing files again
fails it.

Don't pre-extract for hypothetical reuse. Two near-duplicates is the signal to
consolidate; one is not.

## Subagents

Project subagents live under `.claude/agents/`:

- **`plan-critic`** — read-only. Attacks an implementation plan before any code exists:
  checks that every file, function and command it names exists, and rejects a plan with
  no falsifiable acceptance check. Step 3 of [docs/task-lifecycle.md](./docs/task-lifecycle.md),
  capped at two rounds (ADR-0007). `/critique-plan [path]`.
- **`drift-critic`** — read-only. Reads the plan and the branch's full diff and reports
  what the implementation did that the plan didn't call for, what it left out, and what
  contradicts it. Not a bug finder. A deviation recorded in `PLAN.md` or the PR body is
  not drift. `/check-drift [path]`.
- **`task-reviewer`** — read-only. Vets one Backlog or Ready issue before it is handed
  out: staleness, a refuted premise, an empty population, the blast radius the issue
  omits, what verifies the change, and which decisions are the lead's. Spec:
  `docs/specs/task-review-spec.md`.

To check an implementation against its spec, read it against
`docs/specs/<tool>-tool-spec.md` and quote both sides. The spec is the source of truth.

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
