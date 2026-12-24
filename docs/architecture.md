# Architecture

**Status:** As built for the MCP-lite server, 2026-12-10. Every file and target named
below was checked against the repo.

**This file is meant to stay true without maintenance.** Two shapes are banned in it: a
**line-number citation** (cite the heading, symbol or a quotable string instead;
`doc-links.test.ts` blocks them under `docs/`), and a **register**, a list of open gaps or
issue numbers that GitHub already owns and that goes stale without telling anyone. Where
you need a number that moves, name the command that recomputes it.

**Who this is for:** a developer about to change something, usually working with Claude.
The "If you're asked to…" block names the sites a change touches, the hazards the code does
not show, and which of them nothing checks.

---

## Find your block

| If you're asked to… | Go to |
|---|---|
| Add an MCP tool · Change a tool's description | [Add an MCP tool](#add-an-mcp-tool) |
| Add or improve a skill | [Add or improve a skill](#add-or-improve-a-skill) |
| Point a tool at another service · Change the matcher | [Change a hosted service or the matcher](#change-a-hosted-service-or-the-matcher) |
| Verify a change · Debug a lite run | [§9](#9-verification-how-you-know-you-didnt-break-it) |

> **Before you trust a green CI run, read [§9.4, What nothing checks](#94-what-nothing-checks).**

---

## 0. How to use this doc

| Tier | Owns | Read when |
|---|---|---|
| [`CLAUDE.md`](../CLAUDE.md) | **The imperative**: the rules a correct change follows. [`packages/engine/CLAUDE.md`](../packages/engine/CLAUDE.md) and [`eval/CLAUDE.md`](../eval/CLAUDE.md) hold the detail for those directories. | Always; it is auto-loaded into every session. The other two load when Claude opens a file in their directory with the Read tool, and often not from shell commands, so a rule no test catches belongs in the root file. |
| **This guide** | **The map**: the pieces, how they bind, where a change lands, what nothing checks. On conflict, `CLAUDE.md` wins. | Before a change whose blast radius you don't know. |
| [`docs/adrs/`](adrs/) | **The why**: one decision per file, with the alternatives rejected. | A rule looks arbitrary, or you want to change it. |

If this guide and a tool's spec (`docs/specs/<tool>-tool-spec.md`) disagree, **the spec
wins**: it is the contract an implementation is checked against.

**First day.** Put `make`, `node` with `npm`, and `uv` on your PATH (the preflight in
`scripts/test.sh` names them). Run `make install`, then `make test-all`, before you change
anything, so a failure already there is not mistaken for yours. Read §§1–3. Then open one
tool (`packages/engine/mcp-server/src/tools/record-search.ts`), its spec
(`docs/specs/record-search-tool-spec-v2.md`) and one skill
(`packages/engine/plugin/skills/search-records/SKILL.md`) side by side.

### ADR index

<!-- ADR-INDEX-START -->
One decision per file, in [`docs/adrs/`](adrs/). Read one when a rule looks arbitrary, or
when you want to change it. The **"read before you"** column is the routing surface: find
your task, then open that ADR.

| ADR | Decision | Read before you… |
|---|---|---|
| [0001](adrs/ADR-0001-run-network-code-on-the-host.md) | Run all network code on the host; ship only offline code with a skill | add a feature that calls an external API · write a script that ships in a skill · debug a call that returns nothing with no error |
| [0007](adrs/ADR-0007-attack-the-plan-before-writing-code.md) | Attack the plan before writing code and check the diff back against it, with read-only critics; settle task risk at triage | wonder why `/critique-plan` is a command and not a sentence · want a third critique round · want to skip `PLAN.md` because the plan is in the chat · want per-task plans filed under `docs/plan/` · wonder why the drift check is a second agent instead of a `/code-review` flag |
| [0012](adrs/ADR-0012-read-locality-and-record-type-guidance-from-the-wiki.md) | Read locality and record-type guidance from the FamilySearch wiki at runtime; never restate it in the plugin | write a per-country or per-record-type rule into a skill or a tool description · author a reference guide for a country's records · notice a shipped rule assumes the US federal census |

Conventions, and how to add one: [`docs/adrs/README.md`](adrs/README.md). The ADRs about
the old stack were deleted from main; [`docs/old-server.md`](old-server.md) says where
they are.
<!-- ADR-INDEX-END -->

---

## 1. One product

The repo ships **one product: the MCP-lite server**, a TypeScript MCP server of 44
genealogy tools in `packages/engine/mcp-server/`. The model holds the tools. There are no
agents, no hooks, no project and no project files. The server holds no research logic: a
tool reads FamilySearch, the FamilySearch wiki or another service, and answers. The
research method is the model's, and the skills'. The one research state is the
researcher's own `AI Research` tree, a FamilySearch user tree in their account, which the
six `user_tree_*` tools read and write ([§6](#6-state-the-researchers-ai-research-tree));
no tool writes to Family Tree.

Beside it ships an optional **skills-only plugin**, `packages/engine/plugin/`.

The old research stack (project tools, writer tools, plugin agents and hooks, the hosted
web alpha, the prototype worker and the unit eval harness) is at the `old-server` git
tag. [`docs/old-server.md`](old-server.md) maps each old capability to its files there.
Bringing one back means copying it into a tool or a skill.

`small-and-simple/` is independent of all of this: functions for FamilySearch to run in
its own Node server, with their own lockfile and CI job.

---

## 2. The constraint that shapes everything

Claude may run a skill inside a **sandbox with no reliable network egress.** Its allowlist
does not work for arbitrary domains (ADR-0001; the imperative is `CLAUDE.md`, "Architecture
you must understand before changing anything").

- Code that needs the network **runs on the host**: it is an MCP tool.
- Code that ships in a skill must work without the network.
- The two share no files at runtime. They meet only in MCP tool calls: structured JSON in,
  structured JSON out.

**Ask of any new feature: does this need the network?** If yes, it is a tool. If no, it
can be skill prose.

Two traps: a skill script that calls the network is **silently blocked**, with no error
you will recognize; and a skill script must be stdlib-only Python, because nothing
installs packages in the sandbox.

---

## 3. The engine: tools and skills

| Component | Where | What it is for |
|---|---|---|
| **MCP tools**: `src/tools/`, listed in `everyToolSchema` (`src/tool-schemas.ts`; `allToolSchemas`, the advertised list, leaves out `HIDDEN_TOOLS`), dispatched by `src/server.ts` | the host, as the `.mcpb` or the connector's tool server | Network access, and every rule that must hold whatever the model does. A tool contract cannot be argued past. |
| **Skills**: `packages/engine/plugin/skills/<name>/SKILL.md` | wherever Claude runs the skill | Method: how to search thoroughly, how to judge a match. Instructions only. |

Paths in this section are relative to `packages/engine/mcp-server/` unless shown
otherwise. The skills shipped today are listed by `ls packages/engine/plugin/skills/`.

### 3.1 The most important rule in this repo: anchor rules structurally

**A rule that must hold needs a structural anchor. Prose alone decays.** On the old
stack, across 309 turns of one session, every rule with a structural anchor held, and
the ranking rule with none fell from 77% compliance to 3% once compaction evicted the
skill body (`docs/plan/research-performance-2026-07-27.md`, at the `old-server` tag). The
law runs one way: an anchor guarantees a rule survives; the lack of one only permits
decay.

A rule is structurally anchored if the tool rejects the violation, or if the tool's output
feeds a step that cannot proceed without it. So when you are about to write a rule, the
question is where it goes, not how to word it:

| The rule must hold… | Put it in |
|---|---|
| on every call, whatever the model has read | **a tool contract**: validate the input and reject, or shape the answer |
| within one research task | **skill prose**; this is what prose is for |

If a new rule cannot be anchored, say so in the PR and explain why.

### 3.2 How a session enters a skill: `description` is product surface

A skill's `description` decides whether Claude loads it. It is text matching, not a
routing table, so the field is product surface: a description that under-triggers makes a
working skill unreachable, and one that over-triggers steals turns.

- **1024 characters, no `<` or `>`.** `eval/harness/scripts/check_skill_frontmatter.py`
  checks the folded value and the `name`; the `vitest` CI job runs it, and so does
  `make plugin`. Over the cap, a skill fails to load **silently**. Do not relax it.
- A tool's description is the same kind of surface for the tool. Its per-parameter
  `*Exact` descriptions are kept short by `tests/packaging/tool-description-length.test.ts`.

### 3.3 The skills-only plugin

`packages/engine/plugin/` holds `.claude-plugin/plugin.json` and `skills/`, and nothing
else: `tests/packaging/skills-plugin.test.ts` fails on any other tracked file and on
anything else in the packed zip. `make plugin` runs `scripts/package-plugin.mjs`, which
writes `releases/genealogy-plugin.zip` and says when the plugin is empty. The `.mcpb` and
the plugin install separately; the plugin carries no MCP server.

### If you're asked to…

#### Add an MCP tool

Copy `src/tools/wikipedia.ts` and its siblings: `src/types/wikipedia.ts`,
`tests/tools/wikipedia.test.ts`, `dev/try-wikipedia.ts` and
`docs/specs/wikipedia-search-tool-spec.md`.

Sites, each checked:

| Site | Checked by |
|---|---|
| `src/tools/<tool>.ts`, its schema in `everyToolSchema` | `tests/packaging/manifest.test.ts` |
| the dispatch case in `src/server.ts` | `manifest.test.ts` (none missing, orphaned or duplicated) |
| the name in `manifest.json`'s `tools` | `manifest.test.ts` |
| a row in `dev/smoke-calls.ts` | `tests/packaging/smoke-plan-coverage.test.ts` |
| a line in `docs/catalog.md` | `tests/packaging/catalog.test.ts` |
| `docs/specs/<tool>-tool-spec.md` | nothing; a live tool has a live spec |
| `dev/try-<tool>.ts` | nothing |

Hazards nothing checks:

- **The device bridge aborts a call at 60s** (§8). Size the tool's time budget under it.
- **A tool's text is what the model reads.** `tests/packaging/tool-text.test.ts` fails on
  a dropped tool's name, an agent, a skill or project vocabulary in a schema or a
  description, but nothing checks that the description makes the model pick the tool.
- **A tool that needs FamilySearch** takes a `Principal` and gets its token through
  `getValidToken` (`packages/engine/CLAUDE.md`, "Auth architecture").

#### Add or improve a skill

Follow `docs/comparison-testing-guide.md`, "Adding or improving a skill": one skill per
research step, named by the table there, written for any family. A tool change comes
first; a skill is for method no tool can supply. A new capability is a skill, never an
agent.

It ships with at least one case under `eval/tests/skills/<skill>/`, and any change to it
runs its cases: `make skill-cases SKILL=<skill>` (§9.1). Verify it also with the
comparison runs in that guide and lite runs with and without the skill
(`make e2e-lite-run TEST=<slug>` and `SKILLS=0`; `eval/CLAUDE.md`).
A pass in which the skill did not load says nothing about the skill: the closing message
names the skills Claude loaded.

#### Change a hosted service or the matcher

The config fields and their readers are the table in `packages/engine/CLAUDE.md`,
"Secrets/config convention". The `.mcpb` uses the compiled-in defaults unless the user's `config.json`
overrides them. The connector's tool server takes them from its environment
(`src/hosted-config-env.ts`), so a change there needs no engine rebuild. Matcher behaviour:
`docs/specs/matcher-shim-spec.md`; its accuracy: `make matcher-accuracy` (§9.1).

---

## 4. Auth: the principal

Every credential and per-user config read takes a `Principal` (`src/auth/principal.ts`).

| Principal | Bound by | Token from |
|---|---|---|
| `LOCAL` | `src/index.ts`, the `.mcpb` | `~/.familysearch-mcp/tokens.json`, written by the `login` tool; refreshed when expired |
| a connector bearer | `src/http.ts`, per request | the user's FamilySearch token, decrypted from Postgres; never refreshed, never touches `~/.familysearch-mcp` |

`getValidToken(principal)` (`src/auth/refresh.ts`) is the one way a tool gets a token, and
`fsFetch` (`src/utils/fs-fetch.ts`) is the one way it calls FamilySearch with it.
`tests/packaging/credential-reads-in-auth.test.ts` fails when a token-file read appears
outside `src/auth/`. The OAuth contract is `docs/specs/oauth-auth-spec.md`.

---

## 5. External services

| Service | Tools | Default |
|---|---|---|
| FamilySearch APIs | most tools | public; sent with `BROWSER_USER_AGENT`, since Imperva 403s other user agents |
| `wiki-query-api` | `wiki_search`, `wiki_read`, `wiki_place_page` | `DEFAULT_WIKI_API_URL` |
| Pop Stats API | `place_population` | `DEFAULT_POP_STATS_URL` |
| matcher service | `same_person`, `source_screen` | none; FamilySearch's matcher unless `matcher` is `service` |

The two defaults are a developer's host, **publicly reachable** through Tailscale Funnel.
The ingress is recorded in `scripts/tailscale-services.sh` (`check` probes it). Every
external call goes through `fetchWithRetry` or `fetchWithTimeout` in `src/utils/http.ts`;
`tests/packaging/no-bare-fetch.test.ts` fails on any other call to `fetch`.

---

## 6. State: the researcher's AI Research tree

No tool reads or writes a project. What persists:

- On the desktop, `~/.familysearch-mcp/tokens.json` and `config.json` (mode `0o600`).
- On the connector, Postgres: who may call (`connector_tokens`) and each user's encrypted
  FamilySearch token. No research. Beside it on `malachi`, `DATA_DIR/logs/tools/` keeps the
  tool server's log for about 14 days: which tool each account id called, and when.
- On FamilySearch, in the researcher's own account: the `AI Research` user tree, which
  `user_tree_copy`, `user_tree_save`, `user_tree_note` and `user_tree_merge` write and
  `user_tree_find` and `user_tree_read` read. It is public, with its living people hidden
  from everyone but the researcher. No tool writes to Family Tree
  (`docs/specs/user-tree-tools-spec.md`, "Only the `AI Research` tree is written").
  A lite e2e run makes and deletes a tree of its own there, `AI Research lite …`, in
  the operator's account (`e2e-test-spec.md` §17.3).

`tests/packaging/no-fs-outside-store.test.ts` fails when a module outside `src/auth/` and
the bundled-data and build-info readers imports `fs`, so a tool that starts writing files
again reds CI.

---

## 7. The beta deploy: malachi

The connector runs on one host, `malachi`, from `apps/server/proto/`: the web tier
(connector sign-in), the tool server (`build/http.js` in the image from
`apps/server/proto/tools/Dockerfile`), Postgres and an nginx edge
(`apps/server/proto/malachi/README.md`). There is no test server. Only the lead deploys,
with `make malachi-deploy REF=<sha>`, after `make malachi-backup`; a bad deploy is undone
by redeploying the previous commit. `make malachi-check` probes the live stack.
[DEVELOPMENT.md](../DEVELOPMENT.md), "Testing a change before it reaches anyone", is the
procedure.

Any FamilySearch account that connects gets an account here. `GENEALOGY_MAX_USERS` caps how
many sign-in creates, and `make beta-block-user` shuts one out. Testers set up from
[`docs/alpha-testing-guide.md`](alpha-testing-guide.md), whose plugin link is the release
`.github/workflows/plugin-release.yml` publishes from main.

The tool server's door: a bearer token is looked up by its sha256 in `connector_tokens`; a
refusal is a 401 with `WWW-Authenticate`; each user has a cap on concurrent calls
(`USER_CALL_CAP`); `/healthz` probes Postgres and `/livez` probes nothing
(`src/http-server.ts`).

---

## 8. Environments: who loads what

| Environment | Transport | Principal | Skills |
|---|---|---|---|
| Claude Desktop chat or Cowork, with the `.mcpb` | stdio on the host | `LOCAL` | the plugin zip, if uploaded |
| claude.ai or Claude Desktop, with the `Genealogy Research` connector | Streamable HTTP from Anthropic's servers to malachi | connector bearer | the plugin zip, if uploaded |
| The lite runner (`make e2e-lite-run`) | stdio, from an Agent SDK session | `LOCAL`, with a settings folder of the run's own (`docs/specs/e2e-test-spec.md` §17.3) | the plugin's skills, or none with `SKILLS=0` |

The `.mcpb` and the connector offer the same tool names, so a tester switches the
connector off while testing a branch's `.mcpb`.

Other environment differences that bite:

- **The Cowork device bridge caps every MCP call at 60s.** It is a client-side ceiling
  this repo does not set and cannot change. A tool budget above 60s is aspirational
  there: the call is aborted with `tool "…" timed out after 60s` and its result discarded.
  The lite runner registers the server over stdio and is not capped. No automated check
  reaches this; only a live session shows it.
- **Tool deferral.** A client may defer tool schemas (Claude Code does by default, whatever
  their size), so ToolSearch is the load path. `ALWAYS_LOAD` in `src/tool-schemas.ts` marks the tools whose `_meta`
  asks not to be deferred (`tests/packaging/always-load.test.ts`). Claude Desktop does not
  honour that key: in 16 of 17 comparison sessions measured (2026-12-17 to 21) a marked tool
  was a name in the deferred list; in the 17th, a local session, the tester's two answers
  disagree. Whether claude.ai does is unverified. A skill names a tool
  by its bare name, never by a server-qualified one, because the prefix depends on who
  registered the server.
- **Server instructions do not cross Claude Desktop's remote-devices link.** A Desktop chat
  whose tools arrive as `mcp__remote-devices__Genealogy_Research__…` had none of this
  server's `instructions` in 13 of 13 sessions; a local session had them before its first
  tool call in 3 of 3 (2026-12-17 to 21). On that link the server's words reach the model
  only in the descriptions of the tools it loads and in their answers. Text meant to change
  which tools the model loads goes at the start of `person_read`'s description, the tool it
  loads first (`docs/specs/user-tree-tools-spec.md`, "Keeping research notes").

---

## 9. Verification: how you know you didn't break it

### 9.1 What to run

| Command | Covers | Does not cover |
|---|---|---|
| **`make test-all`** (= `scripts/test.sh`) | every offline suite: the malachi stack's tests, the engine and its packaging lints, the eval harness. Runs them all before reporting. No model calls. | anything needing a model or a live API |
| `make engine-test` | `packages/engine/mcp-server` (vitest) and the packaging lints | a live API |
| `make server-test` | `apps/server` (pytest): the malachi web tier, migrations and stack rules | the engine |
| `make proto-store-test` | the connector door and the credential pool against a real Postgres (CI: `vitest-pg`) | the rest of the engine suite |
| `make harness-test` · `make harness-lint` | `eval/harness` (pytest) · ruff, undefined names | a lite run itself |
| `make engine-smoke-stdio` | the built server over stdio, every offline tool called once | network and credentialed rows outside a local run |
| `make engine-smoke-http` | the built connector door on the compose Postgres, every advertised tool but the named exclusions | as above; CI runs only the offline rows |
| `make mcpb` then `./scripts/verify-mcpb.sh` | the packed `.mcpb`: contents, and that it boots with every manifest tool | behaviour in Claude Desktop |
| `cd packages/engine/mcp-server && npx tsx dev/try-<tool>.ts` | one tool against the live API, no MCP layer | the model's use of it |
| `make matcher-accuracy` | the matcher's ranking over the record-hint fixtures with a known answer: AUC and the misranked pairs. Needs `make e2e-login` | everything but the matcher |
| `make e2e-lite-run TEST=<slug>` | one fixture as a lite run: the model with the tools (and the skills, or none with `SKILLS=0`), one turn, graded from its final reply. Live and billed; `DRY_RUN=1` spends nothing | anything outside that fixture |
| `make skill-cases SKILL=<skill>` | one skill's cases (`eval/tests/skills/<skill>/<case>/`: a research question and checks on what the run did), three runs a case with the skills-only plugin's skills and three without them: whether Claude loads the skill, whether each check passes, and whether the runs without the skills fail it (`docs/specs/e2e-test-spec.md` §18). Live and billed, about a dollar a run; nothing it writes is committed | whether the server and skills together answer a fixture, which is a lite run; a `target-` check, which is shown and decides nothing |
| `make e2e-validate TEST=<slug>` | a fixture's stripping lint | the fixture's answer |

### 9.2 The lint layer

Drift is CI-enforced. In `packages/engine/mcp-server/tests/packaging/`, among others:

| Test | Asserts |
|---|---|
| `manifest.test.ts` | `manifest.json`'s `tools` equals `allToolSchemas`, every tool in `everyToolSchema` has one dispatch case in `src/server.ts`, and every surface refuses a call to a hidden tool |
| `smoke-plan-coverage.test.ts` | every advertised tool is smoked or a named exclusion |
| `catalog.test.ts` | `docs/catalog.md` names every tool, and any tool count it states is right |
| `skills-plugin.test.ts` | the plugin holds skills only; every skill has a case under `eval/tests/skills/<skill>/`, and every folder there is named for a skill |
| `skill-names.test.ts` | every backticked word in a skill's `.md` is a name the server has: a snake_case word is in `allToolSchemas` or is a property key in `src/`, the value in `key: value` is in that parameter's `enum`, and any other word is a property key or a quoted string somewhere in `src/`. It reads words, not meanings |
| `tool-text.test.ts` | no tool text names a dropped tool, an agent, a skill or project vocabulary |
| `src-reachability.test.ts` | every file under `src/` is reachable from `src/index.ts` or `src/http.ts` |
| `no-fs-outside-store.test.ts` · `no-bare-fetch.test.ts` · `credential-reads-in-auth.test.ts` | no file writes, no bare `fetch`, no token reads outside `src/auth/` |
| `doc-links.test.ts` | every repo path, markdown link and `make` target cited in the docs resolves; slash commands too, for `CLAUDE.md` and `.claude/` |
| `adr-links.test.ts` | ADR fields, the paths an ADR cites, and this file's ADR index |

Outside it: `check_skill_frontmatter.py` (§3.2), and
`eval/harness/scripts/check_e2e_fixtures.py`, which blocks a PR from its own workflow
(`.github/workflows/check-e2e-fixtures.yml`) and is not part of `make test-all`, so a
fixture change can pass locally and fail in CI.

### 9.3 The eval tier: lite runs and the comparison round

Two measurements, both live and billed, neither in CI:

- **Lite runs** (`make e2e-lite-run`): one fixture's question, one turn, graded by a reply
  judge and then blind by a genealogist with `/grade-e2e-run`. The contract is
  `docs/specs/e2e-test-spec.md` §17; the conventions are `eval/CLAUDE.md`.
- **The comparison round**: the same research done in Claude Desktop with the MCP server
  and, separately, with a browser, scored per GitHub issue
  (`docs/comparison-testing-guide.md`). `make comparison-import` copies a closed issue
  into `eval/runlogs/comparison/`.

### 9.4 What nothing checks

**Read this before you trust a green CI run.**

The register is the `nothing-checks` label, not a table here:

```sh
gh issue list --state open --label nothing-checks                       # the whole register
gh issue list --state open --label nothing-checks --search "<mechanism>"  # just yours
```

A new gap is a labelled issue (`CLAUDE.md`, "Work you find along the way"). Search by the
label, not the phrase: titles name the mechanism, not the shape.

These gaps change how a correct change is made:

1. **No CI job builds the malachi images.** `make server-test` checks the stack's rules,
   and `make malachi-check` probes the live host, but a Dockerfile that no longer builds
   is found at deploy time. Build `apps/server/proto/web/Dockerfile` and
   `apps/server/proto/tools/Dockerfile` locally when you touch what they copy.
2. **Connector-only behaviour is first tried on the live server.** Connector sign-in and
   its "sign in again" link cannot be reached from a laptop, because Claude reaches a
   connector from Anthropic's servers.
3. **The network and credentialed tool calls run only locally.** CI runs the offline rows
   of both smokes; a tool that breaks against the live API stays green until someone runs
   its `dev/try-<tool>.ts`, `make engine-smoke-stdio` or a lite run.
4. **Nothing checks that a description triggers.** No job measures whether a skill's
   description loads it, or a tool's description gets it picked. A lite run's closing
   message names the skills that loaded.
5. **Every measurement describes the eval corpus, not production.** The one
   production figure is `make malachi-tree-usage`: how many of the connector's research
   sessions called a save to the `AI Research` tree. It says nothing of how good the
   research was. Lite runs, comparison runs and `make matcher-accuracy` are live, billed or
   login-gated, so no CI job runs them, and none answers "is this better for a real
   user?" Do not quote a rate from them as a production figure.
6. **The 60s bridge cap** (§8) is visible only in a live Cowork session.

---

## 10. Doc map

| Question | Read |
|---|---|
| How does a task get from issue to merge? | [`docs/task-lifecycle.md`](task-lifecycle.md) |
| How do I build, run, test, deploy? | [`DEVELOPMENT.md`](../DEVELOPMENT.md) |
| What rule must I follow? | [`CLAUDE.md`](../CLAUDE.md), and [`packages/engine/CLAUDE.md`](../packages/engine/CLAUDE.md) for a tool |
| What does tool X do? | `docs/specs/<tool>-tool-spec.md`, which wins over this guide |
| What tools and skills exist? | [`docs/catalog.md`](catalog.md) |
| Why is it built this way? | [`docs/adrs/`](adrs/), index in §0 |
| How does a tester add the connector and the plugin? | [`docs/alpha-testing-guide.md`](alpha-testing-guide.md) |
| How do I add or improve a skill, or run a comparison test? | [`docs/comparison-testing-guide.md`](comparison-testing-guide.md) |
| How do lite runs, fixtures and grading work? | [`eval/CLAUDE.md`](../eval/CLAUDE.md), [`docs/specs/e2e-test-spec.md`](specs/e2e-test-spec.md) §17, [`docs/e2e-testing-guide.md`](e2e-testing-guide.md) |
| The `.mcpb` package contract | [`docs/specs/mcpb-package-spec.md`](specs/mcpb-package-spec.md) |
| The simplified GedcomX a tool returns | [`docs/specs/simplified-gedcomx-spec.md`](specs/simplified-gedcomx-spec.md) |
| The self-hosted beta and the comparison round, still being built | [`docs/plan/self-hosted-mcp-beta.md`](plan/self-hosted-mcp-beta.md), [`docs/plan/mcp-browser-comparison.md`](plan/mcp-browser-comparison.md) |
| Setup paths no check reaches | [`docs/testing-guides/`](testing-guides/): OAuth tokens, the `.mcpb` install |
| Dependency advisories | [`docs/dependency-security-advisories.md`](dependency-security-advisories.md) |
| Where is the old stack? | [`docs/old-server.md`](old-server.md) |
| What is wrong, and what is next? | The project board. §9.4 points at it rather than copying it. |
