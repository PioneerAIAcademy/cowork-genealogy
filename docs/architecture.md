# Architecture

**Status:** As built, verified against the repo 2026-08-31. Every count and file
reference below was confirmed at a source site; where a claim could not be
verified, it says so.

**This file is meant to stay true without maintenance.** Two shapes are
therefore banned in it, and both were swept out on 2026-08-09: a **line-number
citation** (cite the heading, symbol, or a distinctive quotable string instead —
`doc-links.test.ts` blocks new `.ts`/`.py`/`.mjs`/`.md` ones under `docs/`,
outside `docs/plan/` and the dated `docs/deep-dives/` records), and a **register** — a list of
open gaps, open questions, or issue numbers that GitHub already owns and that
goes stale without telling anyone. Where you need a number that moves, name the
command that recomputes it.

**Who this is for.** Two readers, and the doc is written for the first one:

1. **A developer — junior or senior — about to change something**, usually
   working with Claude. Each of §§3–9 ends with **"If you're asked to…"** blocks
   naming the sites a change touches, the hazards that are not obvious from
   reading the code, and — critically — **which of them nothing checks**.
2. **A developer new to the repo.** See the first-day path in §0.

**Who this is not for.** Genealogists working on skill prose and evals — that
is `eval/JUNIOR-WALKTHROUGH.md` (first PR) and `eval/SENIOR-WALKTHROUGH.md`
(reviewing a PR). Different audience, different workflow.

---

## Find your block

| If you're asked to… | § |
|---|---|
| Add an MCP tool · Add a skill · Change a skill body · Add a plugin agent | [§3](#if-youre-asked-to) |
| Change routing · Add a sub-skill · **Fix a skill that isn't triggering** | [§4](#if-youre-asked-to-1) |
| Give an agent a new tool · Restrain something · Change `PROTECTED_PROJECT_FILES` · Add a hook | [§5](#if-youre-asked-to-2) |
| Add a field to `research.json` · Add an enum value · Add a tree field | [§6](#if-youre-asked-to-3) |
| Add a viewer feature · Change what the sandbox runs · Add a control-plane endpoint | [§7](#if-youre-asked-to-4) |
| Change hosted agent config · Deploy or rehearse the prototype on Beanstalk | [§8](#if-youre-asked-to-5) |
| Verify a change · Debug a failing e2e run · Add a unit eval test · Write a spec · **Write a rule that behaves differently when no user is present** | [§9](#if-youre-asked-to-6) |

> **Before you trust a green CI run, read [§9.4 — What nothing checks](#94-what-nothing-checks).**
> Much of this system has no automated guard, and several of those gaps fail
> *silently* in production while CI stays green.

---

## 0. How to use this doc

### Read this first if the vocabulary is new

[`docs/gps-research-flow.md`](gps-research-flow.md) explains the **Genealogical
Proof Standard (GPS)** this entire system implements — define the question,
plan, search, extract, correlate, conclude — and the domain words this guide
uses freely: *assertion*, *source*, *proof summary*, *tier*, *exhaustiveness*,
*FAN*. Twenty minutes, and §§3–6 stop being opaque.

**Glossary** — terms used here that are not defined where they first appear:

| Term | Meaning |
|---|---|
| **Cowork** | Anthropic's sandboxed-VM product that runs Claude with a plugin. One of four environments this system runs in (§8). Not the same as Claude Code or Claude Desktop. |
| **MCP** | Model Context Protocol — the tool-call interface between the model and our host-side server. |
| **`.mcpb`** | The desktop-extension package format. Our MCP server ships as one; it installs into Claude Desktop and runs on the host. |
| **E2B** | Third-party microVM vendor. Hosts the per-session sandbox in the web product (§7). |
| **GedcomX** | The genealogy data interchange format. **Simplified** GedcomX is our reduced, snake_case subset — the schema of `tree.gedcomx.json` (`docs/specs/simplified-gedcomx-spec.md`). |
| **assertion** | One evidence claim extracted from one source, persisted in `research.json`. |
| **proof summary / `ps_id`** | The written argument resolving one research question, carrying a confidence **tier**: `proved`, `probable`, `possible`, `not_proved`, or `disproved` (a closed enum — `enums.schema.json`). "Tier ≥ probable" in §4 means `proved` or `probable`. |
| **sidecar** | A raw search payload stored at `results/<log_id>.json` instead of inside `research.json`, so the co-edited file stays small (§6.1). |
| **staging** | The host-side write of a sidecar into `results/.staging/` by the search tool that produced it, later finalized by `research_log_append` (§6.1). Acquisition tools stage through the same envelope: `record_read` and `image_transcribe` (which `extraction_append` logs with the read's own ref when it extracts from it; an `image_transcribe` entry with no ref is refused unless it records a failed call), and `person_read`, whose staged read is evidence only: `project_create` reads the person itself (`personId`) and builds the starting tree from that read, and checks a hand-entered fact against staged reads before citing it to the FamilySearch Family Tree. |
| **projection** | A compact, filtered read of a large document — what `project_context` and `research_query` return instead of the whole file (§6.3). |
| **compaction** | When a long session's context is summarized to fit the window. Skill bodies can be evicted by it — the reason §3.1 exists. |
| **fixture** | Two different things. `eval/fixtures/mcp/` holds **mocked tool responses** for unit runs; `eval/tests/e2e/<slug>/` holds a **benchmark case** (a starting project plus expected findings). |
| **run log / `.ann.json` / active** | A committed record of one eval run; its human annotation; and "active" meaning its snapshot hash still matches the current skill files. All three are load-bearing for the CI gate on skill PRs (§3 "Change a skill body"). |
| **rubric / judge / validator** | The unit-eval trio: per-skill grading criteria, the LLM grader, and a deterministic per-skill check (§9.3). |
| **shadow mode** | A guardrail that records violations without denying them, pending calibration. `guardrail-enforcement-spec.md` **§4** lists every guardrail's instrument, binding environment, and enforcing-vs-shadow status. |

### First day

0. **Prerequisites on PATH:** `make`, `node` + `npm`, `pnpm`, and `uv` — all
   four named by `scripts/test.sh`'s preflight.
1. `make install`, then **`make test-all`** — confirm green *before* you change
   anything, so a pre-existing failure isn't mistaken for yours. It is the
   whole gate (it delegates to `scripts/test.sh`, which the PR template names);
   nothing else needs running before a PR. See §9.1 for the per-suite targets.
2. Read [`docs/gps-research-flow.md`](gps-research-flow.md) (the domain).
3. Read §§1–3 here (the shape).
4. Open one skill (`packages/engine/plugin/skills/research/SKILL.md`),
   one agent (`packages/engine/plugin/agents/record-structurer.md`), and one tool
   spec (`docs/specs/record-search-tool-spec-v2.md`) side by side. That triangle
   is the whole system in miniature.
5. Then §§4–9.

### The three tiers, and what each one owns

Facts about this system live in one of three places:

| Tier | Owns | Read when |
|---|---|---|
| **`CLAUDE.md`** (repo root) | **The imperative.** "List every spelling." "Pass `encoding="utf-8"`." The rules you must follow to make a correct change. | Always — the only tier auto-loaded into every session. |
| **This guide** | **The map.** What the pieces are, how they bind, where a change lands, what nothing checks. It restates an imperative only where you need it to size a blast radius, and names `CLAUDE.md` as that rule's owner. **On conflict, `CLAUDE.md` wins.** | Before a change whose blast radius you don't already know. |
| [**`docs/adrs/`**](adrs/) | **The why.** One decision per file: forces, alternatives tried and rejected, consequences knowingly accepted. Its Context/Decision/Alternatives are frozen history; its `Applies to`/`Enforcement` pointers are live and CI-linted. | A rule looks arbitrary, or you want to change it. Index below. |

If this guide and a per-tool spec (`docs/specs/<tool>-tool-spec.md`) disagree,
**the spec wins** — it is the contract an implementation is checked against.

### Tense: "Today" vs "Direction"

This guide describes the system **as built**, in the present tense. Several
things it describes are known to be the wrong shape and are being moved. Those
carry an explicit callout:

> **Today:** how it works right now — build against this.
> **Direction:** where it is going, with the issue, plus the one instruction
> that keeps your change from making the move harder.

A `Direction` note carries the instruction, not the reasoning. Where the
reasoning is a decision, it is an [ADR](adrs/); where it is a measurement, it is
the run-log corpus (`make e2e-corpus`); where it is a claim that was argued and
**disproved**, it is
[ADR-0009](adrs/ADR-0009-refuted-agent-design-claims.md), the refutation ledger.
There is no longer a standing critique document — it was retired 2026-08-09
because everything in it except that ledger was a status snapshot that went stale
faster than its readers noticed.

### ADR index

<!-- ADR-INDEX-START -->
One decision per file, in [`docs/adrs/`](adrs/). Read one when a rule looks
arbitrary, or when you want to change it. The **"read before you"** column is the
routing surface — find your task, then open that ADR.

| ADR | Decision | Read before you… |
|---|---|---|
| [0001](adrs/ADR-0001-run-network-code-on-the-host.md) | Run all network code on the host; ship only offline code into the VM | add a feature that calls an external API · write a script that ships in a skill or hook · debug a call that returns nothing with no error |
| [0002](adrs/ADR-0002-decompose-into-tools-skills-and-agents.md) | Decompose into MCP tools, skills, and plugin agents by what each needs | add any capability and wonder where it goes · choose between a skill and a subagent · add a tool for something the model could just do |
| [0003](adrs/ADR-0003-anchor-cross-turn-rules-structurally.md) | Anchor cross-turn rules structurally rather than in prose | write a new rule into a `SKILL.md` or agent body · fix a compliance failure by making an instruction clearer · reinforce a rule that keeps being violated |
| [0004](adrs/ADR-0004-dual-spell-mcp-tool-names-in-agent-frontmatter.md) | Spell every MCP tool name under all three server registrations | grant or deny a tool to a plugin agent · write a `ToolSearch` query · rename the desktop extension |
| [0005](adrs/ADR-0005-ship-the-write-lockdown-as-a-plugin-hook.md) | Ship the write lockdown as a plugin `PreToolUse` hook | add a guardrail · restrain the main thread · try to stop the agent doing something with an allow-list · change `PROTECTED_PROJECT_FILES` |
| [0006](adrs/ADR-0006-restrict-capability-by-tool-identity.md) | Restrict capability by tool identity, not by prompt or parameter | need a delegated agent to do *part* of what a tool can do · write "you must only use this for X" in an agent body · add a `mode` parameter to scope a writer tool |
| [0007](adrs/ADR-0007-attack-the-plan-before-writing-code.md) | Attack the plan before writing code and check the diff back against it, with read-only critics; settle task risk at triage (§2) | wonder why `/critique-plan` is a command and not a sentence · want a third critique round · want to skip `PLAN.md` because the plan is in the chat · want per-task plans filed under `docs/plan/` · want to add a "Risky" tier back to the lifecycle · are about to hand a schema, auth, or plugin-agent change to a junior · wonder why the drift check is a second agent instead of a `/code-review` flag |
| [0008](adrs/ADR-0008-sync-schema-copies-eliminate-generate-or-lint.md) | Sync the schema copies by elimination, automatic generation, or lint — never by hand | see four copies of one enum and reach for codegen · add a generate step to a build · wonder why `packages/schema` generates its enums but the engine doesn't · propose defining the schema in Zod · add a fifth copy |
| [0009](adrs/ADR-0009-refuted-agent-design-claims.md) | Keep a standing ledger of refuted agent-design claims | propose a `same_person` write-boundary discriminator · propose "routing as a tool" as the fix for a routing failure · quote a compliance rate, violation count or cost figure from an older write-up · vet an issue whose premise is one of those rows |
| [0010](adrs/ADR-0010-record-structural-bets-in-a-ledger.md) | Record every structural bet in one ledger, and treat only a researched rejection as a bar | run `/find-big-wins` · wonder what happened to a structural idea that was proposed and never filed · want a `docs/ideas/` folder or anywhere else to park ideas · cite a ledger row against a new proposal · re-propose an idea the ledger says was rejected |
| [0011](adrs/ADR-0011-put-guardrails-at-the-write-boundary.md) | Put a guardrail that must hold at the write boundary, not in skill prose | answer a compliance failure by strengthening a `SKILL.md` sentence · decide where a new "this must always hold" rule lives · design a completion gate, a write invariant, or a lockdown · argue a boundary check would be too strict to ship · convert a skill into a skill-agent pair · route the orchestrator to a paired agent |
| [0012](adrs/ADR-0012-read-locality-and-record-type-guidance-from-the-wiki.md) | Read locality and record-type guidance from the FamilySearch wiki at runtime; never restate it in the plugin | write a per-country or per-record-type rule into a prompt · author a reference guide for a country's records · fold a skill's `references/` into an agent body · notice a shipped rule assumes the US federal census |

Conventions, and how to add one: [`docs/adrs/README.md`](adrs/README.md).
Not yet written: state and the writer/projection tools, self-contained agent
bodies, duplicated `references/`, the casing seam, model routing,
descriptions-as-triggering.
<!-- ADR-INDEX-END -->

---

## 1. Two products, one repo

This repo ships **two independent products** that share a schema and a research
engine.

| | **The engine** (Cowork plugin + desktop extension) | **The hosted web workbench** |
|---|---|---|
| **Artifacts** | a `.mcpb` desktop extension + a plugin `.zip` | a FastAPI control plane + a React client, deployed |
| **Where it runs** | user's machine (host) + the Cowork VM | Fly.io today, AWS in production |
| **Source** | `packages/engine/{mcp-server,plugin}` | `apps/{server,web,electron}`, `packages/{viewer-ui,schema}` |
| **Toolchain** | **npm** | **pnpm + turborepo** (`apps/{web,electron}`, `packages/*`, `eval/app`); **uv / Python** (`apps/server`) |
| **Build** | `make mcpb`, `make plugin` | `make server`, `make web`, `make deploy` |
| **Covered by** | §§2–6, 8 | §7 |

**The engine is deliberately outside the pnpm workspace.** `pnpm-workspace.yaml`
carries a `!packages/engine/**` negation. The reason is the lockfile, not the
build: both shipped artifacts — the `.mcpb` staged by `scripts/build-mcpb.mjs`
and the E2B sandbox image built from `apps/server/sandbox/e2b.Dockerfile` —
install a clean production tree with `npm ci --omit=dev` from
`packages/engine/mcp-server/package-lock.json`. The required `vitest` job builds
the `.mcpb` and the plugin `.zip` on every PR and verifies the `.mcpb` with
`scripts/verify-mcpb.sh`, but **no CI job builds the E2B image**, so a lockfile
that stopped being npm's would first go wrong there, at a release.
Neither artifact copies the development `node_modules`, and the plugin `.zip`
has no dependency step at all. The dependency runs one way only: **the web side
depends on `packages/schema`, never on the engine.**

Memorable commands live in the **`Makefile`** (`make help` lists them). The
hosted POC runs entirely on mocks — `make server-mock` needs no E2B, Anthropic,
or OAuth credentials.

---

## 2. The constraint that shapes everything

Cowork runs Claude inside a **sandboxed Linux VM with no reliable network
egress.** Its allowlist does not work for arbitrary domains.
*(Imperative owned by `CLAUDE.md` § "Architecture you must understand".)*

Everything else in the engine follows from that one fact:

- Code that needs the network **must run on the host** → it is an MCP tool.
- Code shipped **into the VM** must work without it → skills, agents, hooks, and
  any bundled Python.
- The two halves **share no files at runtime.** They communicate only through
  MCP tool calls: structured JSON in, structured JSON out.

**The question to ask about any new feature: does this need the network?** If
yes, it is an MCP tool on the host. If no — data processing, formatting,
templating, judgment — it can live in the VM.

Two traps this sets:

- A skill or hook script that calls out to the network is **silently blocked** by
  the egress proxy. It does not error in a way you will recognize.
- Those scripts must be **stdlib-only Python**. Non-stdlib imports may not be
  present in the VM, and pip installs slow every invocation.

---

## 3. The engine's three-way decomposition

Three kinds of component, each placed by what it needs. *(Paths in this section
are relative to `packages/engine/mcp-server/` unless shown otherwise.)*

| Component | Count | Where | What it is for |
|---|---|---|---|
| **MCP tools** — `src/tools/`, advertised on every surface via `allToolSchemas` in `src/tool-schemas.ts`, plus the two connector-only tools in `src/tools/project-view.ts` | every tool in `allToolSchemas`, plus those two on the connector | host | Network access (FamilySearch, the wiki sidecar, OpenRouter OCR) and **validate-before-persist** writes to project state. Invariants live here because a tool contract cannot be argued past. |
| **Skills** — `packages/engine/plugin/skills/<name>/SKILL.md` | **2** | VM, in the session's own context | Judgment and procedure: GPS doctrine, routing, when-to-stop criteria. A skill folder may also carry `references/` (§3.3) and `templates/`. |
| **Plugin agents** — `packages/engine/plugin/agents/*.md` | **31** | VM, **fresh context** | Heavy or capability-restricted work delegated off the main thread. Each spawns with **no session state** — only its own `tools:` allow-list and its `model:` pin. (`disallowedTools:` was deleted from all five on 2026-08-30 — §5.2.) |

The thirty-one agents are `gps-mentor`, `record-structurer`,
`proof-conclusion`, `research-exhaustiveness`, `person-evidence`,
`search-full-text`, `search-images`, `search-records`, `citation`, `question-selection`, `search-wikipedia`, `convert-dates`,
`search-familysearch-wiki`, `check-warnings`, `translation`, `tree-edit`, `validate-schema`,
`hypothesis-tracking`, `locality-guide`, `historical-context`,
`timeline`, `search-external-sites`, `source-evaluation`, `survey-surname`, `search-hints`, `conflict-resolution`,
`init-project`, `tree-survey`, `research-plan`, `where-else-to-search` and `evaluate-search-results`.

> Plugin agents (`packages/engine/plugin/agents/`) are consumed by the **Cowork
> runtime** and are a different thing from Claude Code subagents
> (`.claude/agents/`, which are developer tooling for this repo — today
> `plan-critic`, `drift-critic`, `rubric-critic`, `skill-improver`, and
> `task-reviewer`). The
> multi-spelling rule in §5.2 applies to plugin agents only; these declare bare
> tool names.

### 3.1 The most important rule in this repo: anchor rules structurally

**A rule that must hold for hours needs a structural anchor. Prose alone
survives about three compactions.**

This is measured, not asserted. Across 309 turns of a real session
(`docs/plan/research-performance-2026-07-27.md` §5.3): **every rule with a
structural anchor held at 100%, and every rule that decayed had none.** The
ranking doctrine fell from **77% compliance to 3%** once compaction evicted the
skill body from context.

Two qualifications, both from the source:

- **The law runs one way only.** Three rules in that audit were unanchored, and
  one of them held anyway (its rate even rose). An anchor *guarantees* survival;
  the absence of one merely *permits* decay. "It's unanchored and it's fine" is
  not evidence against the law.
- **The audit measured one skill.** It covers `search-records`, whose body was
  resident for 228 of the 309 turns, and the source says explicitly that the
  criterion is general but the per-skill audit "should not be assumed" elsewhere.
  It also exempts plugin agents, which get fresh context per invocation and
  cannot decay this way.

`make e2e-compaction` is the corpus-scale follow-up to this single-session
measurement — it splits every committed e2e run at its compaction boundaries
and checks a narrower, already-partly-anchored case: whether `record_search`'s
`subjectId` argument (`search-records.md` agent prose, feeding a fold in
`record-search.ts` — see ADR-0003) keeps being supplied late in a session.
Raw supply is lower late in a session and the shipped nudge shows no lift
there — but most of that gap is not decay: the tool's own schema permits
omitting `subjectId` for a person not yet in the tree, and that is what most
late-segment omissions turn out to be on manual review. See ADR-0003's
Consequences for the caveat and the worked example.

A rule is **structurally anchored** if any of these holds:

1. **The tool rejects the violation.** (`research_append` refuses the write.)
2. **The output feeds a step that cannot proceed without it.**
3. **It leaves a durable trace the agent re-reads.** (A trace nothing re-reads
   is not an anchor.)

So when you are about to write a new rule, the question is *where it goes*, not
how to word it:

| The rule must hold… | Put it in | Example |
|---|---|---|
| across hours, many turns, past compaction | **a tool contract** — validate and reject | the write-boundary invariants in `research_append` |
| for the main thread, which no allow-list can narrow | **a `PreToolUse` hook** (§5.4) | the raw-write lockdown |
| for one delegated agent | **that agent's `tools:`** — omit the capability — or a narrowed tool (§5.3) | `extraction_append` |
| within a single skill invocation | **skill prose** — this is what prose is *for* | "dispose of the remaining plan items in one call, then consult the gate" |

> **Direction.** Both gates the §4 law named moved into the tool: the
> **mentor gate** as a refusal — since removed, with gps-mentor off the default
> `/research` path — and the **tree-encoding gate** as a warning on
> `opWarnings`: owed findings (an `encode` item for a likely claim no tree object
> carries). It ships warn-only rather than as a refusal per the 2026-08-24
> no-override ruling until Stage 1c measures its fire rate. **If you are
> adding a new cross-turn invariant, do not add it as prose.** If it cannot be
> anchored, say so in the PR and explain why.

### 3.2 How a session enters a skill: `description` is product surface

The outermost binding is **text matching**, not a routing table. A skill's
`description` frontmatter decides whether an utterance triggers it; an agent's
`description` decides whether the Cowork orchestrator auto-delegates to it.

That makes both fields product surface, not documentation. A description that
under-triggers makes a working skill unreachable; one that over-triggers steals
turns from the right skill.

- **1024-character cap, no angle brackets**, doubly linted:
  `eval/harness/scripts/check_skill_frontmatter.py` (CI **and** the plugin
  packaging script, checking the *folded* value so a long multi-line description
  cannot escape to install time) and
  `tests/packaging/skill-description-length.test.ts`.
  **The cap binds where the Agent SDK loads the file** —
  `packages/engine/plugin/skills/*/SKILL.md` and
  `packages/engine/plugin/agents/*.md` (both harnesses stage them, the hosted
  control plane passes `plugins=[{"type": "local", …}]`, Cowork loads the
  plugin). It does **not** apply to this repo's own `.claude/skills/`, which a
  Claude Code session reads directly and nothing stages into an SDK run — two
  have sat over the cap for months, and a proposal to widen the lint to them was
  closed invalid for exactly that reason. **They are not evidence about the SDK
  path in either direction; do not cite them as such.**
  **1024 is a hard limit, not a house style. Over it, the entry fails to load —
  silently.** The PR that added the lint (2026-07-18) is where it bit:
  `proof-conclusion`'s description had drifted to 1,220 characters, with eleven
  others sitting within ~25 of the cap. Do not relax it, and do not treat a
  description near the cap as safe because it currently works.

  A 2026-08-09 probe saw 1,105- and 2,000-character descriptions *register*
  intact under both load paths on one CLI build. **That does not license going
  over.** Registering is not the same as loading correctly, the SDK's behaviour
  is not ours to pin, and the vendored `improve_description.py` describes
  over-length descriptions as *truncated* — a failure that would look like a
  triggering regression rather than an error. Cowork's own install-time
  validator is untested by any of it.

  Stay well under regardless: a description is resident in the orchestrator's
  context on every turn.
- **Descriptions are tuned empirically, not by taste.** `eval/triggering/` holds
  the vendored description optimizer; `docs/skill-lifecycle.md` owns the
  workflow.

**A description is not the only binding between an utterance and a skill** — for
a sub-skill reached through `/research`, the routing table is. If something isn't
triggering, work out which one missed before you edit anything: see **"Fix a
skill that isn't triggering"** at the end of §4.

Most utterances should land on `research` (§4). Sub-skills keep their own
descriptions because a user may still invoke any of them directly.

### 3.3 `references/` — the fourth artifact, duplicated on purpose

None of the 2 skills carries a `references/` folder today (`search-records`, the last, is an
agent now); a skill that does has it loaded on demand, in-session, for material
too long to sit in the skill body.

**A reference is loaded deliberately only if its own `SKILL.md` names it** — or if
a reference the body names links on to it. Nothing lists a `references/` folder at
runtime, so a file neither route reaches is never loaded on purpose: in the normal
path it costs no prompt tokens, while carrying every byte of the drift risk.

Both halves of that are claims about the normal path, not about reach. **An
unnamed file is not out of reach.** Both environments put every skill's
`references/` folder in front of a session — the harness copies each skill
directory into the workspace's `.claude/skills/`, and the Cowork `.zip` ships the
whole plugin — so a model that globs can read any of them, unreviewed. Measured,
not theorised: `ut_convert_dates_012` globbed `**/*`, read three files on that
test's exemption list, and one of them changed its answer.

`tests/packaging/skill-reference-reachability.test.ts` enforces that, and is
where the still-unreached files are listed. Its exemption list **only shrinks** —
an entry leaves by the file being deleted or wired into its `SKILL.md`, and the
test fails on a stale entry either way, so it cannot outlive the problem. **A new
reference that nothing names fails CI.** Read that list rather than recomputing:
it carries a measured reason per file, which a grep cannot.

The same test pins the other direction: **a `SKILL.md` naming a `references/`
file that is not on disk fails CI too**, since the agent is then told to read
something it cannot open. **Nothing is exempt from this half** — its exemption
list is empty, so a dangling pointer fails outright. The one entry it ever
carried was `project-status` naming a render source for both its summaries that
had never existed in this repo; both pointers were deleted rather than the file
written, because `SKILL.md` already states what each summary must carry and
`rubric.md` grades them on that coverage and on being distinct from each other,
so there was no layout contract to lose.

**Reachable is not read, and what gates it is the skill's reference-manifest
block — not the file, and not the strength of the wording.** A file listed in the
block a `SKILL.md` uses to enumerate its references gets read; a file named
anywhere else in the same body is read almost never, however imperative and
however unconditional. Measured over the committed e2e and unit run logs — the
unit logs record built-in calls in `builtin_tool_calls`, the e2e logs in
`tool_calls` beside the MCP calls, both including calls made inside a subagent,
so a skipped `Read` does leave a trace:

| how the `SKILL.md` names it | file | read |
|---|---|---|
| `**Load reference files before proceeding:**` + list | `question-selection/question-formulation.md` | 10/10 |
| a `## Reference files` table, row reading "Always" | `historical-context/historical-broad-context.md` | 11/11 |
| `Reference files in references/:` block | `conflict-resolution/weighing-evidence.md` | 7/7 |
| an imperative trailing a paragraph about something else | `person-evidence/evidence-standards.md` | **0/18** |
| a bare noun phrase, not an instruction | `check-warnings/warning-checks.md` | **0/16** |
| point-of-use, gated on "for that year" | `search-records/census-field-availability.md` | **0/25** |

The last row is a historical measurement: that file has since been **deleted**,
which is what the 0/25 argued for. Its census-schedule content is now
fetched from the wiki by an unconditional member of a labelled Step 2 pre-work
block (ADR-0012), and the craft the wiki does not carry was folded into the body.
The row stays because it is the sharpest measurement of the effect this section
documents — a bolded, unconditional, point-of-use imperative that still read zero.

Positive unit fixtures only — a negative fixture is a skill correctly declining,
which loads nothing, and including them understates every row.

**The effect is per-skill, and one file controls for everything else.** In the
three skills with no manifest block, 14 of their 15 reference files sit at zero
across 59 positive runs. `places-guidance.md` is the control: `historical-context`
and `conflict-resolution` name it in the same sentence word for word — "**Places:**
When resolving or writing places, follow `references/places-guidance.md`" — and
name it *above* their manifest blocks. It reads 0/11 and 0/7 while the files
listed below it read 11/11 and 7/7. Same file, named earlier in the body than the
block that beats it — block membership is the whole difference. The 15th file is the ceiling
wording alone buys — `search-records` marks `collection-quirks.md` bold and
"Required, not optional", and it reaches 4/25.

**Conditionality is the second-order effect, and it operates inside the block.**
`historical-context`'s three rows run "Always" 11/11, "When interpreting
relationship terms" 7/11, "When place discrepancies or date conflicts arise"
4/11. The same gradient shows on tool calls: `locality-guide`'s Step 3 mandates a
single-turn parallel batch and ends "Do not drop any call — parallelize, don't
prune." Its unconditional members — `wiki_search`, `collections_search`,
`volume_search`, `external_links_search` and all four `wiki_place_page` sections —
run at 96–97% across 73 e2e segments. `wiki_read` is named in the *same sentence*,
as the one exception, because it needs a URL from `wiki_search` first: 24/73, and
still only 24/69 once you condition on `wiki_search` having returned non-error.
Tool type, framing, position and skill are all held constant. (Not airtight — the
logs cannot confirm a *usable* URL came back every time.)

**Transport is not the axis.** Across 187 e2e `research-plan` segments its two
instructed `Read`s run at 72% and 67% — above five of that body's six instructed
MCP tools, beaten only by `research_append` at 97%. (The unit tier for the same
skill inverts this; cite the e2e figure.) Do not justify a design on Reads being
less salient than tool calls.

What follows for design: **a file named outside the manifest block will not be
read, at any wording** — and moving one into the block buys the read by paying its
tokens on every invocation, whether the case arises or not. A bolded point-of-use
imperative was added to `census-field-availability.md`; it stayed at zero.
Per-case guidance — this record type, this collection, this jurisdiction — has to
arrive on a call the agent is already making, or become a precondition in the
writer tool (ADR-0011). §3.4's playbook result is an instance of this rather than
a separate fact about agents: what was measured there was a per-record-type read
with no manifest block to sit in.

**The first of those two is now measured, and it lands harder than the block
does.** A `craftNotes` payload returned from `project_context` — a call
`record-extractor` (since retired) made on every spawn — was adopted on **289 of 289** eligible
assertions across 12 of 12 census tests, against a baseline of **0 of 1,638 over
six runs**, while honouring every carve-out the note declared (zero leak onto the
record types it excluded). It was adopted **even though it contradicted the census
informant table in the agent body**, and the model obeyed against its own stated
reasoning — persisting notes that read "the enumerator recorded what a household
member reported" beside an informant set to the enumerator. So a payload on a call
the agent already makes is not merely read, it is *authoritative*: it beats the
body. **The consequence is a split, not a green light.** A rule that must hold
belongs in the writer tool, where a later payload cannot override it; this channel
carries only craft the body is silent on. Ledger row and the licensing limits:
ADR-0010; the pre-registered thresholds and every arm's result are on the issue
that row cites.

A skill can read its own sibling files; the failure is **across** skills. Claude
Code's relative-path resolution from one SKILL.md into another skill's folder is
unreliable (claude-code#17741). So guidance several skills must follow
identically is **physically duplicated** into each one rather than linked.

**One family is duplicated today, and it is the lint-guarded one:**

| File | Copies | Distinct contents | Lint |
|---|---|---|---|
| `places-guidance.md` | 5 | 2 | `tests/packaging/skill-guidance.test.ts` |

The other two families are **gone**. `validation-protocol.md` ran 11 → 2 → 1
(the `citation` copy went) → **0**, and `research-log-protocol.md` 3 → 1 → **0**,
both retiring when the last `search-records` copies were deleted. The
long-standing note here that "the two surviving `validation-protocol.md` copies
contradict each other" described a two-file disagreement that no longer has two
files: what each copy said is now either enforced by the writer tool's own error
contract or stated once in the body that used to point at it.

The history is worth keeping because it is the argument for the lint: nine
`validation-protocol.md` copies and two `research-log-protocol.md` copies were
named by no `SKILL.md`, so nothing loaded them deliberately; three of the nine
also carried the retired "run `validate_research_schema` after writing"
doctrine, and four named a `check-warnings` trigger their skill cannot reach —
it writes `questions` or `plans`, never `assertions` or `person_evidence`. A
duplicated family with no lint decayed in exactly the way the guarded one did
not.

The `places-guidance` lint holds 4 copies byte-identical to a canonical at
`packages/engine/plugin/references/places-guidance.md` — a path deliberately
**absent from `package-plugin.mjs`'s `INCLUDE`**, so the canonical is a
build-time anchor that never ships into the VM. The 5th copy belongs to
`init-project`, whose canonical "copy it from a `person_read` result" bullet
names a step it no longer takes (`project_create` carries the
`standard_place`). It is exempted **by name** in `SKILLS_WITH_SPECIALIZED_COPY`
— but pinned to a **sha256 of its own content**, so an edit inside it fails CI
until the hash moves in the same diff. `research-plan` carried a specialized
copy too until it was deleted under the lead's 2026-08-31 ruling and the two
rules it needed were inlined into its body (now `agents/research-plan.md`). **Copy that shape, not a bare
exemption**, when a fourth family gets a lint: every skill must land in exactly
one of the two lists, and the test asserts that too.

> **Today:** editing a duplicated reference means editing every copy by hand and
> knowing which divergences are deliberate — now only for `places-guidance.md`,
> which is the family that has the lint.
> **Direction:** either lint a shared core plus a
> per-skill "who calls what" section, or derive each copy at build time from the
> skill's `allowed-tools`. **The cheapest move is the one actually taken: delete
> them.** `validation-protocol.md` largely restated rules `research_append`'s
> error contract already enforces at write time, and a rule the tool rejects
> needs no prose copy at all — so the two unguarded families were removed rather
> than shrunk or linted. **Before adding a copy, say why in the PR — and name it
> in the `SKILL.md`, or you are shipping a file nothing loads on purpose — and
> that a globbing model can still read, unreviewed.**

### 3.4 Agent bodies are self-contained — do not split them

Everything an agent needs at runtime lives inline in its `.md`. **No sibling
reference files read at runtime, no build-time assembly.** Both alternatives
were measured on `record-extractor` and reverted.
*(Imperative owned by `CLAUDE.md` § "No playbook/reference files for agents".)*

- **On-demand `Read` failed in three modes.** With the files provably reachable,
  the agent read the playbook on some tests, ignored it on others, and
  over-applied it on others — 6/19 against a 12–14/19 baseline. No error is
  raised on a skipped read. It is no longer *invisible*, though:
  `builtin_call_record` (`eval/harness/harness/skill_runner.py`) records built-in
  calls off the `PreToolUse` hook — the one site that sees calls made inside a
  Task-spawned subagent — and the e2e orchestrator records them in its own
  `tool_calls` list, so both tiers now show whether a reference was read.
  Older statements that a skipped `Read` "leaves no trace" predate it.
  The playbook was a per-record-type read with no manifest block to sit in, so
  §3.3's rule covers it.
- **Build-time assembly** works mechanically but splits the reviewed artifact
  from the executed one. Here the prompt *is* the product: whoever edits a
  fragment must see the whole body it lands in, and seeing the real size is the
  pressure that produces a smaller prompt.

The cost is knowingly accepted: there is no per-record-type ownership surface, so
a probate specialist edits the same file as everyone else. **Revisit only with a
mechanism that cannot silently skip.**

### 3.5 Model and effort routing

Per-step routing of **model** and **reasoning effort** exists **only through plugin
agents.**

| Surface | Honored where | Today |
|---|---|---|
| **Main thread** `model` + `effort` | hosted alpha and beta, both harnesses — not Cowork | `packages/engine/plugin/main-thread.json`: `claude-sonnet-5-5` at `low` (lead, 2026-11-30: Haiku 5.5 caused too many problems on the research skill). Read by `apps/server/app/agent/main_thread.py` (the alpha's runner and control plane, the beta worker) and `eval/harness/harness/main_thread.py` (both harnesses), and passed as `ClaudeAgentOptions(model=, effort=)`, the `--model` / `--effort` flags. Nothing else sets either: no `fly.toml` key, no environment variable, no per-project model. The control-plane image copies the file (`deploy/Dockerfile`); the Cowork zip leaves it out |
| **Agent `model:`** | Cowork, hosted, both harnesses | every agent names one (`tests/packaging/agent-model-effort.test.ts`). `tree-survey`, `where-else-to-search`, `evaluate-search-results`, `historical-context` → `claude-sonnet-5-5`; `init-project`, `research-plan`, `search-wikipedia`, `search-familysearch-wiki`, `validate-schema`, `survey-surname`, `search-images`, `translation`, `search-hints`, `hypothesis-tracking`, `citation`, `timeline`, `record-structurer`, `conflict-resolution`, `search-full-text`, `check-warnings`, `question-selection`, `source-evaluation`, `person-evidence`, `search-external-sites`, `convert-dates`, `tree-edit`, `research-exhaustiveness`, `locality-guide`, `search-records`, `gps-mentor`, `proof-conclusion` → `claude-haiku-5-5` |
| **Skill `model:` / `effort:`** | nowhere | a skill cannot set either, and none declares one |
| **Agent `effort:`** | Cowork, hosted, both harnesses — Cowork and Claude Code verified live 2026-08-25 | every agent names one. `search-wikipedia`, `search-familysearch-wiki`, `validate-schema`, `tree-survey`, `init-project`, `where-else-to-search`, `translation`, `tree-edit`, `hypothesis-tracking`, `search-external-sites`, `timeline`, `record-structurer`, `conflict-resolution`, `convert-dates`, `check-warnings`, `evaluate-search-results`, `locality-guide`, `research-plan`, `search-records`, `source-evaluation`, `person-evidence`, `search-full-text`, `search-hints`, `research-exhaustiveness`, `question-selection`, `survey-surname`, `gps-mentor`, `proof-conclusion` → `low`; `search-images`, `citation` → `medium`; every other agent → `high`. It outranks the session's `--effort` and a `.claude/settings.json` `effortLevel` (CLI 2.1.308, `apps/server/dev/probe_effort_capture.py`, 2026-11-03) |
| **Per-spawn effort** (CLI 2.1.294+) | the `Agent` call's own `effort` field, which outranks the agent's `effort:` | nothing sets it, and the model set it on none of ~7,000 recorded spawns (committed e2e and unit run logs, and medium and low runs, 2026-11-03). The alpha logs a per-turn count of spawns that carry one; `api_calls.effort` records each request's `output_config.effort`, and `make alpha-costs` splits the by-agent table on it |

> **A skill cannot set its model or effort.** To route a step to a different
> model or level, delegate it to a plugin agent and set both in its file.
>
> **Agent `effort:` takes `low|medium|high|xhigh|max` or an integer**, and is a
> property of the agent *definition*. From CLI 2.1.294 the `Agent` tool's call also
> takes an `effort`, which overrides the definition's (the field is withdrawn from the
> schema when `CLAUDE_CODE_EFFORT_LEVEL` is set, which is why the hosted settings never
> use that variable). The model is told to set it only when asked, and nothing else sets it. 2.1.294 also carries two flag-driven mechanisms —
> lowering an *unpinned* subagent's effort, and a per-subagent `<total_tokens>` budget
> keyed on the session's effort. On the hosted path's API key on 2026-10-20 the first
> did not fire (helper at `high` unpinned), and the second was unstable: no
> `<total_tokens>` reminder through the subagent's second request in four sessions
> (orchestrator `high` and `medium`), one at `15000000 tokens left` on main and subagent
> alike in a fifth (`high`), and none at `medium` minutes later — so no smaller budget
> was ever seen under a lowered orchestrator (`apps/server/dev/probe_effort_capture.py`). The definition's field binds wherever `.claude/agents/*.md` is parsed, which is the hosted
> control plane (`stage_plugin_agents` + `setting_sources=["project"]`), both
> harnesses, **and Cowork — verified live on 2026-08-25**, the way the `model:` pins
> were. A probe plugin pinned `record-extractor` to `effort: low` and a `PreToolUse`
> hook read the payload back: four subagent tool calls in a macOS Cowork session, every
> one `{"level": "low"}` against the session's `high`. The same hook in Claude Code
> showed `{"level": "low"}` for a pinned agent beside `{"level": "xhigh"}` on the main
> thread, one session. **The payload spells it as an object, not a string** — a grep
> for `"effort": "low"` finds nothing.
>
> **And know the ceiling before you plan around it.** Because agents are the only
> surface, the share of work that *can* be routed to another model is the share
> that runs inside one: `Agent` is **3.8% of all tool calls** across the 145
> committed e2e runs, and **5.2%** in the 14 runs since 2026-07-31. A model swap
> on an agent moves a few percent of the session, not the session.
>
> **That ceiling is a property of which steps are agents today, not a law.** It
> rises when a skill becomes a skill-agent pair, which is the one mechanism here
> that moves a step's work — and its body — off the main thread. Read the figure
> as the current population, and re-measure it rather than quoting it at a
> proposal that would change it.

**`.claude/settings.json` also carries a `permissions.allow` list**, reducing
repeat permission prompts for commands verified genuinely read-only or
scratch-scoped in practice but not covered by Claude Code's built-in
auto-allow set (which includes undocumented "read-only forms of `git`" per
its own docs, without enumerating which subcommands qualify — an explicit
entry here removes that ambiguity rather than duplicating a guarantee).
JSON carries no comments, so the file itself is not the rationale's home:
the safety case for each entry — what was checked, what was ruled out, and
why — lives in the commit message that added it. Read the current file for
the exact list; `git log -p -- .claude/settings.json` for why each entry is
there. `record_search` is the one non-obvious entry — it is not read-only (stages a sidecar under
`results/.staging/`, pruned after 24h — `results-staging.ts`), kept because
the writes stay in the tool's own scratch directory — the entry itself is a
bare string, and the adding commit's own text doesn't make that argument: it
calls `record_search` read-only outright, which this paragraph corrects.

### 3.6 The lane rule — classify a finding before you edit prose

An e2e failure, an eval miss, or a user complaint is **not** automatically a
prose bug. Before editing any `SKILL.md` or agent body, classify it:

| Lane | Finding is… | Fix goes to |
|---|---|---|
| 1 | a tooling defect | an MCP tool PR |
| 2 | an eval defect (judge, rubric, or fixture is wrong) | an eval PR |
| 3 | a **record-type craft gap** — this census/probate/deed handled wrong, other types fine | **Depends on whose gap it is.** An *agent* finding → the table for that type inside the agent body ; agents carry no sibling reference files, by decision (§3.4). Extraction is not an agent finding: roles and classifications are decided in code (`src/utils/record-extract.ts`, `src/utils/structured-document.ts`), so an extraction craft gap is lane 1. A *skill* finding → that skill's own `references/` file — skills do have them (§3.3). Either way a table edit is scoped: it changes one type and nothing else. |
| 4 | **core doctrine** — a rule that applies across record types or skills | the stewarded prose edit, gated by the unit suite. **Often the same file as lane 3; the difference is blast radius, not location.** If your edit changes behavior on records you didn't look at, it's lane 4. |
| 5 | a **triggering / routing miss** — the skill never ran | the `description` (§3.2) or the routing table (§4), **never the body**. See "Fix a skill that isn't triggering" at the end of §4. |

**Most findings are lanes 1–2, and prose edits never compensate for a tool or
eval bug.** Full version: `docs/skill-lifecycle.md` §5 and `CLAUDE.md`'s lane
rule — **note both define four lanes; lane 5 is this guide's addition** and has
not yet landed in either owner. On conflict, `CLAUDE.md` wins.

### If you're asked to…

**Add an MCP tool.** Mechanics: `DEVELOPMENT.md` "How to add a new feature".
Architecturally:

- **The spec comes first** — `docs/specs/<tool>-tool-spec.md`. A live tool must
  have a live spec, and the spec is what the implementation gets checked
  against. Copy `src/tools/wikipedia.ts` and its sibling four files as the
  template.
- **Every key the handler reads is on the schema.** `server.ts` refuses any
  argument key absent from the tool's `inputSchema.properties` before the
  handler runs (`rejectUnknownArgs`, `src/utils/unknown-args.ts`), so a key the
  handler reads but the schema omits is unreachable over MCP while every
  handler-level test stays green. Advertise it, or, for a deliberate unadvertised
  alias, add it to `ACCEPTED_ALIASES` there with its reason (a snapshot test pins
  that list). The unit harness applies that same compiled guard before each mock tool
  call, so an eval refuses the argument keys production refuses instead of
  silently dropping them — though it fails OPEN, with a warning, when the build
  is missing or node faults, so it narrows the gap rather than closing it.
  **The reverse gap is the one still caught by nothing:** a key the handler
  READS that is on neither the schema nor `ACCEPTED_ALIASES` is unreachable over
  MCP while every handler-level test stays green. That stays unguarded by ruling
  (lead, 2026-10-29): closing it needs TypeScript-type parsing, for the
  lower-severity half of the pair.
- **Four sites, and the drift test covers three of them.**
  `tests/packaging/manifest.test.ts` asserts `manifest.json`'s `tools` array ↔
  `allToolSchemas`, **and** parses `src/server.ts` for the dispatch chain —
  advertised-but-undispatched, dispatched-but-unregistered, and duplicate cases
  all fail. Forgetting the `if (request.params.name === "…")` block used to ship
  a tool that fell through to the `Unknown tool: …` throw closing
  `src/server.ts`'s `CallToolRequestSchema` handler, on its first real
  call with CI green; that is now a CI failure. The chain lives in
  `createServer(principal)` there; `src/index.ts` (the shipped `.mcpb`, binding
  `LOCAL`) and `src/http.ts` (the search-agent prototype's Streamable HTTP
  tool server — ONE front door with two paths since self-hosted beta E1. A
  request carrying `X-Genealogy-Project-Id` is the worker path: a
  `PgS3ProjectStore` bound from that header, fenced on the attempt's claim
  (`X-Genealogy-Turn-Id` / `X-Genealogy-Claim-Epoch`), and 403 unless the bearer
  is the one stamped on that open turn of that project (U4). Every other `/mcp` request
  is the connector path: the bearer is looked up by sha256 in
  `connector_tokens`, the project comes from the call's own `/proj_<16 hex>`
  `projectPath` rather than a header, a refusal is 401 with
  `WWW-Authenticate`, and a call naming no project binds a store that refuses
  every project tool and answers `project_list` with the caller's projects plus
  one fresh path, which `make engine-smoke-http` checks against a seeded second
  user) are entrypoints that only connect
  a transport, so a new arm goes in `server.ts` and both get it. A
  commented-out `case` does not
  count as live, and if dispatch is ever refactored to a lookup map the
  extraction guard fails rather than silently passing.
- **A connector-only tool has its own sites.** Its schema stays in
  `src/tools/project-view.ts`, `createServer` adds it for a connector principal
  alone, its `dev/smoke-calls.ts` row carries `connectorOnly: true`, and it has
  no `manifest.json` entry. No string literal of its name goes in the dispatch
  chain: `manifest.test.ts` reads each one as a dispatch case and fails on a tool
  outside `allToolSchemas`. Contract: `docs/specs/project-view-tools-spec.md`.
- **If your tool signals failure by RETURNING `{ ok: false }` rather than
  throwing** — a fifth site, conditional on that shape, and the count above does
  not include it. Add the tool to `OK_FALSE_IS_FAILURE` in `src/tool-result.ts`
  and route its dispatch arm through `writerToolResult`. The dispatch sets
  `isError` only from its `catch`, so a returned failure otherwise reads to the
  model — and to the eval harness's guardrail detectors — as a *successful call*.
  `tests/packaging/writer-tool-results.test.ts` pins every arm already in the
  list, but nothing can pin a tool never added to it, which is why this bullet
  exists. Mirror it in `mock_mcp.py`'s `OK_FALSE_IS_FAILURE_LIVE` too if the tool
  is live in the unit harness; a drift lint there fails if you don't. Exclude a
  tool only when `ok: false` is its **answer about its subject** rather than its
  own failure — `merge_warnings`, whose dry run reports that a merge *would* be
  rejected, is the only such tool today. A connector caller is the one exception to
  the mark: its copy of a refusal carries a `refused` note and no `isError`
  (`connectorToolResult`), because a chat host draws `isError` as a red error box.
  The same holds for a routine answer a tool *raises*: throw `RoutineAnswer`
  (`src/tool-result.ts`) when the tool answered about its input or subject (no
  page found, a cap reached), and a plain `Error` when it could not answer (a
  timeout, an unreachable service, an ended session); a connector caller gets
  the first under an `answer` note, and every surface keeps `isError` on the second.
  A fault a tool *returns* as `ok: false` is tagged with `markFault` so a connector
  caller keeps `isError` on it; a project-read catch does this with
  `faultIfProjectRead(e, result)`, since `readProjectJson` throws a `ProjectReadFault`
  for a failed store or a corrupt file and a plain `Error` for a missing one.
- **If your tool reads the project files** — list `projectPath` in `required`
  (it is added for you in `src/tool-schemas.ts` unless the tool is one of the
  six in `src/utils/project-gate.ts`): `server.ts` refuses a call with no
  project before the tool runs, so the tool carries no no-project branch. Add
  the tool to `CALLS` in
  `tests/tools/no-project.test.ts` — that list is backed by a derivation test
  that traces each tool's imports transitively and flags any project-reading tool
  absent from both `CALLS` and `OPTIONAL_PROJECT_TOOLS`. Read and write through the
  `project-io` / `results-staging` / `image-store` helpers or `getProjectStore()`
  (`src/store/`), with project-relative refs — never `fs` and never an absolute
  path. A tool that imports `fs` fails `tests/packaging/no-fs-outside-store.test.ts`,
  because the same tool has to work under a backend that is not a directory.
- **Also touch, and nothing will tell you if you don't:** `src/types/<name>.ts`
  (shared response types), `dev/try-<name>.ts` (a one-shot live-API smoke script
  — your only real debugger when the MCP harness swallows errors),
  `tests/tools/<name>.test.ts`, `docs/catalog.md`'s tool table, `READ_ONLY` in
  `src/tool-schemas.ts` if concurrent calls cannot corrupt project state (§5.2),
  and — if a skill will call it — an `eval/fixtures/mcp/` fixture.
- **Changing an existing tool's response type also breaks its fixtures**, in the
  other direction: add or rename a required field and every fixture for that tool
  is now a shape the tool cannot return.
  `packages/engine/mcp-server/tests/packaging/mcp-fixture-shape.test.ts` derives
  the field list from the handler's `Promise<T>` and fails on the mismatch, so
  this one does tell you — top-level key names only, and blind to a wrong value.
- **If it calls an external service:** the base URL/key is a field on `AppConfig`
  (`src/types/auth.ts`) plus a `get*` helper in `src/auth/config.ts`, read from
  `~/.familysearch-mcp/config.json`. **Never a `process.env` fallback** — the
  file is the sole source. Throw **LLM-instruction errors**: the message must
  tell Claude what to do next, not just what failed.
- **If it scores whether two persons are the same:** call `matchPairs`
  (`src/utils/matcher.ts`), never `scorePair` or the matcher service directly.
  config.json's `matcher` picks the backend, neither falls back to the other,
  and every call returns the active backend's floors with the scores
  (`docs/specs/matcher-shim-spec.md`).
- **Every network leg goes through `fetchWithRetry` (`src/utils/http.ts`)** —
  the global `fetch` never times out and a stalled upstream hangs the call
  forever. Size the budget under **60s** or accept that Cowork loses the tail:
  the device bridge caps every MCP call at 60s (see "Other environment
  differences that bite"), so any budget above it is honoured only on the
  stdio paths (harnesses and hosted, both verified) and silently truncated in
  Cowork. Size a raise from the measured e2e corpus, not by guessing.
  The same module raises Node's per-address connect-attempt timeout from its
  250 ms default to 2 s when it loads (`raiseConnectAttemptTimeout`): measured
  2026-10-22, every connect to the wiki host from one machine took 261 to 337 ms,
  longer than the default wait, and 9 of 20 fresh processes reading a wiki page
  failed with `ETIMEDOUT` at the default, none of 20 at 2 s. A connect slower than
  2 s to an address that is not the last Node tries is still given up on.
- **Reuse before you write:** `getValidToken(principal)` for auth (never re-implement
  token plumbing), `place-resolver.ts` / `place-api.ts` for places, and
  `BROWSER_USER_AGENT` from `src/constants.ts` for any FamilySearch endpoint —
  FS sits behind Imperva and **403s non-browser UAs**.
- **Parameters are camelCase** (§6.4). Generic tools with a provider parameter,
  **not one tool per provider** — tool count is context budget in every session.
- If it ingests untrusted external text (OCR, full-text, record contents), know
  that **this repo has no prompt-injection doctrine at all** — a grep of the
  whole plugin and MCP source returns zero hits, while that text reaches an agent
  holding `research_append`. There is nothing to follow, so say what you did in
  the PR (`gh issue list --state open --search "prompt injection"`).
- **Nothing sees the new tool until you rebuild, and each environment differs.**
  Claude Code: `make engine-build`, then **start a fresh session** — `.mcp.json`
  points at the compiled `build/`, and a live session holds the old catalog. The
  harness targets (`harness-test`, `eval-skill`, `e2e-run`) carry `$(ENGINE_BUILD)`
  and rebuild for you. Cowork: `make mcpb` and reinstall the extension, then fully
  quit and reopen Claude Desktop. Hosted: `make deploy` (which rebuilds the image),
  or `E2B_TEMPLATE_NAME=genealogy-agent-dev make sandbox-image` to verify against a
  dev template first — the `genealogy-agent` image bakes its own engine and
  `make server-e2b` does **not** rebuild it (§7). A bare `make sandbox-image`
  rebuilds PRODUCTION's template in place. `docs/skill-lifecycle.md` → "Rebuilding and reinstalling"
  covers the Claude Code and Cowork rows; the hosted row is only here.

> **On the User-Agent, the rule is conditional.** `genealogy-mcp-server/<version>`
> is what the four non-FamilySearch tools send today (`wikipedia`, `wiki_search`,
> `wiki_read`, `wiki_place_page`) and is correct for them; `wikipedia` adds the
> repo's URL, because Wikimedia throttles agents without contact details. It is also exactly
> what Imperva 403s on any FamilySearch endpoint. So: **FamilySearch →
> `BROWSER_USER_AGENT`; anything else → the service's own convention.** The
> deleted `mcp-tool-scaffolder` subagent stated it unconditionally — because its
> canonical template was one of the non-FS tools — which is part of why it and
> its two siblings were removed.

**Add a skill.** Note first that under the lead's 2026-09-22 ruling a new
capability is an **agent**, not a skill — copy
`packages/engine/plugin/agents/search-images.md`, the smallest agent that
carries the `summary_for_user` return contract, and see "Agent frontmatter"
below. **Do not copy `agents/search-wikipedia.md`**: it is exempt from that
contract, and a copy of it fails `agent-return-contract.test.ts`. What follows
applies to the skills that remain. Don't mutate the reference file. Then:
`docs/skill-authoring-guide.md` for the body; the `description` is linted twice
at 1024 chars (§3.2); a skill meant to run inside `/research` also needs a
**routing row** (§4) or it will never be reached; no network in `scripts/`; no
`model:` pin. It does not exist in Cowork until `make plugin` + reinstall.

**Change a skill body.** **Classify the finding first (§3.6)** — most are tool or
eval bugs wearing prose costumes. If it really is prose: keep cross-turn rules
out of it (§3.1), then run `make eval-skill SKILL=<name>` — **and grade it.**

> Touching *anything* under `packages/engine/plugin/skills/**` — including a
> `references/` file or a comment — arms `.github/workflows/check-runlogs.yml`,
> which **blocks the PR** unless the run log you add (or, if you add none, the
> newest full-skill run log) has a snapshot that matches your branch and an
> `.ann.json` that carries a correction for every dimension of
> each **sampled** test — the tests named in the run log's `review_sample`
> (3 rotation + 1 targeted + 1 random, plus every test that failed, scored a 1 or 2 on any dimension, or carries a coerced_routing_negative_to_na warning, so the
> count varies by run).
> A run log without that field, which is every one written before
> sampling shipped, still owes every dimension of every test.
> Annotations are written **only** through the CRUD UI (`make
> eval-ui`); hand-writing them is forbidden. A behavior-neutral edit can instead
> take the `eval-cosmetic-skip:<skill>` label from a senior for each skill whose
> change is behavior-neutral, which relaxes **the snapshot rule only**, for that
> skill only — the annotation rule still runs against the prior run log — and
> expires on every new push. **`forget-and-rederive` is exempt**
> (`RUNLOG_GATE_EXEMPT_SKILLS`), because it has no unit suite. `research` was
> formerly exempt but gained a trigger corpus and is now gated. Full rules:
> `eval/CLAUDE.md` → "GitHub Action rules".

Remember the unit suite grades a *single invocation in fresh context* — it will
happily bless a cut that removes something only a multi-hour session needs.

**Add a plugin agent.** Write the body self-contained (§3.4), spell every
tool (§5.2), pin `model:` deliberately, and give it an `AGENT_WRITABLE_SECTIONS`
lane if it holds `research_append` (plus `agentCallers` rows for every writer
tool it holds — "Give an agent a new tool", §5). Register it in the worker's
`EXPECTED_AGENTS`, in `DELEGATION_EDGES`, and in `agent-return-contract.test.ts`
(heading or `PENDING`) — the full list, with
what each wants, is in `docs/skill-to-agent-pair-conversion.md` → "What adding an
agent trips". Then run `make agent-smoke` (§8) — its registration arm now runs
in CI (`server-tests.yml`, keyless), but its dead-stub arm does not.
A new agent is a new hand-off option for `research`, but nothing stales
`research`'s run log over it: the snapshot fingerprints the frontmatter of the
agents it **lists**, and a new file is not listed until the next run. Run
`make eval-skill SKILL=research` yourself when the new agent's `description`
could pull a routing test toward it.

---

## 4. Orchestration — the `research` skill

> For the whole run laid out unit by unit — every skill and agent in call order, its
> gate, what it owns, what it reads and what it writes — see
> [`docs/skill-dataflow.md`](skill-dataflow.md). It maps the routing table below onto
> the write-ownership manifest; both of those stay authoritative.

There **is** an orchestrator, and it is a skill:
`packages/engine/plugin/skills/research/SKILL.md`. It is deliberately thin —
"the GPS work itself happens in the sub-skills."

1. **Project state drives routing, not conversation state.** The orchestrator
   reads `research.json` through `research_query` and derives where the project
   is: which questions have plans, which log entries lack assertions, which
   conflicts are open, which proofs lack verdicts.
2. **A 21-row routing table maps state → next sub-skill** — in
   `research/SKILL.md` under `## What to do`, the table whose header row reads
   `| If research.json has... | Invoke |`. The table is the source of truth and
   is not duplicated here. Its `Invoke` column is a **literal tool call, by the
   name written in the cell** — "writing `proceed to research-exhaustiveness`
   and then hand-authoring the fields that skill would have written is not
   invoking it." The column is **mixed**, and the spelling is what says which:
   an entry spelled `@plugin:<name>` is an `Agent` spawn of that agent, and
   every other entry is a `Skill` call. The formerly paired rows —
   `research-exhaustiveness`, `proof-conclusion` and `person-evidence` — take
   the spawn, and their same-named thin skills have all been deleted:
   the agent is now the only entry point, for the
   orchestrator, for a user who names it, and for its unit-eval suite
   (`docs/skill-to-agent-pair-conversion.md` §0, which owns this rule).
   **The table is not the only routing surface in the file.** The section headed
   `## Direct user requests name a destination, not a shortcut`
   overrides a direct request for a downstream skill and sends the router back
   through the table; a change to routing behaviour that edits only the table
   can be reversed by that section.
3. **One loop, in the router.** It runs every job the same way: one step per turn
   (below), decisions logged to the audit-trail fields. **Only the router reads
   `--autonomous`,** for a trigger and two rules. Its own flag branch went with
   S2, and six others (`search-external-sites`, `question-selection`, `search-records`,
   `research-plan`, `agents/proof-conclusion.md`, `agents/gps-mentor.md`) were
   folded in beside it on the lead's call, because the browser never sends the
   flag and every one of those branches was dead on a hosted run. The router has
   since come to read it again: besides the trigger in its description, an
   autonomous message is always a job, never a bounded ask, and the router hands
   `userPresent: no` to
   `search-external-sites` and `question-selection`, which get it on no other run
   (`docs/specs/e2e-test-spec.md` §5 quotes each rule). Those two read that field,
   not the string (§9.5 below). The router also sends it to `person-evidence`, on a "Wrap it
   up." turn as well, but `agents/person-evidence.md` no longer
   reads it.
   `agents/search-records.md` hands back `userPresent: no` for
   search-external-sites only when its delegation says the search is part of an
   autonomous run, which the router's search-records delegation does not carry;
   the router sets the field itself when it spawns search-external-sites. Outside
   the plugin, the flag is sent by the e2e harness's opening message; by
   `opening_prompt` in `apps/server/proto/demo.py`, the prototype's default opener
   (`make proto-demo` when no `--prompt` is given, and the `cap_main_real` and
   `concurrent_rss_heavy` cases of `make proto-bounds`; their `-aws` twins run the
   same scripts); and by the research unit tests that open with it: `ut_research_005`
   and `ut_research_023`, which pin the trigger and the always-a-job rule, and
   `ut_research_ue1`, `ut_research_uh1` and `ut_research_uq1`.
   Offline suites pin that the flag is sent; none can see what the router does
   with it. Only the paid eval runs do.
   **gps-mentor runs only when the user asks for a second opinion, and the router
   does not yield on its verdict.** The one verdict table in the file is advisory
   — `address_first` is surfaced and recorded, and does not block, re-open a
   resolved question, or force a remediation skill. A second, blocking table
   said the opposite for seven weeks — a merge had restored text that an
   earlier change deliberately deleted — and it was ruled out and removed.
4. **Completion is gated once in the router, once in the tool.** Before
   `project.status = "completed"` is written via `research_append`, the router
   checks the **tree-encoding gate** — no owed `encode` item, an affirmed claim at
   `probable` or better with no tree object (`project_context.owedFindings`) — and
   the tool refuses while a blocking conflict
   is unresolved. No `proof-critique` verdict is required: gps-mentor is off the
   default path, and `proof-conclusion`'s completing summary tells the user they
   can ask for a second opinion. **`proof-conclusion` owns that write** — ruled 2026-09-01 and applied to `research/SKILL.md` when
   continuous work shipped (2026-09-23). Three surfaces already said so and the router
   contradicted all three: `docs/specs/schemas/ownership.json` names
   `agent:init-project` and `agent:proof-conclusion` as the `project` section's
   only callers, `agents/proof-conclusion.md` §8 makes the call, and the
   router's own `allowed-tools` grants no writer tool. The router verifies the
   tree-encoding gate and re-invokes `proof-conclusion`; it never writes the
   status.
5. **Stop conditions:** `project.status == "completed"`, an explicit user halt,
   or a genuine logged blocker. These describe the *job*, not the turn.
6. **The attached-records step runs in code, before the first question.** The
   "Objective but no questions" row calls, for each `subjectPersonIds` entry,
   `extraction_append({ projectPath, personId })` (extract every indexed record
   FamilySearch has attached to the person and link each as an unchecked
   attachment link) and then `timeline_build({ projectPath, personId })` (the
   person's timeline, built from those links), before `@plugin:question-selection`.
   Two main-thread tool calls per subject and no agent: 5.0–19.7 s cold to read,
   extract and link 5–20 attached records (live, 2026-11-04,
   `docs/specs/research-append-tool-spec.md` §11.8) and 50 ms to 1.4 s for the
   timeline (`docs/specs/timeline-build-tool-spec.md` §8). "A timeline for a
   person" is a bounded ask that runs the same two calls and stops. Attachment
   links are checked only on request: person-evidence takes them up only for a
   question whose assertions have no other live link
   (`docs/specs/research-append-tool-spec.md` §11.8).

   **A turn runs ONE step** (step mode, decision 25,
   `docs/specs/research-step-mode-spec.md`): it reports the step and ends with
   "Continue with &lt;label&gt;?", so finishing a sub-skill is where the turn
   stops. `packages/engine/plugin/hooks/step_boundary.py`, loaded as a library,
   enforces that boundary on the FS prototype and the hosted alpha always (deny,
   then halt), on every e2e run (the e2e harness runs `--step-mode unattended` by
   default, answering each boundary `/research --autonomous Continue.` as a researcher
   would, the flag kept so the router keeps passing `userPresent: no`), and in the
   unit harness only where a test opts in through `execution.step_mode`. On the
   connector and in Cowork the plugin hook `step_gate_hook.py` imports it and
   denies every out-of-group spawn, never halting. Before any search a job stops
   three times: after setting up the project, after choosing the question, and
   after planning the searches. "Keep going." reads as "Continue.": no plane
   replies for the researcher.

**Two contracts the orchestrator enforces on itself**, both load-bearing for
§§5–6: it never extracts records inline (every positive/partial log entry routes
through `extraction_append` — `recordIds` for FamilySearch records, one
`record-structurer` spawn for any other source), and it never writes identity links or eliminations inline
(`person-evidence`, `conflict-resolution`, `hypothesis-tracking` own those).

> **Direction.** Only **6 of the 17 rows are mechanically
> computable**, and those six were never the ones failing — the other 11 need
> judgment and belong in prose. So the routing table is **not** moving into a
> tool wholesale. The cheap 80% is folding `logIndex.hasLinkedAssertion` into
> `project_context`, which covers three rows with no new tool and no new prose
> rule to remember. **Don't propose "routing as a tool" as a fix for a routing
> failure without reading the first row of
> [ADR-0009](adrs/ADR-0009-refuted-agent-design-claims.md)** — it was the rev. 1
> headline and was demoted after measurement.

> **Direction.** `eval/tests/unit/research/` now exists: trigger
> corpus (15 tests) plus stubbed routing tests covering rows 1–4 and the
> shortcut guard. Row 14 (post-verdict `address_first` handler) is now
> gradeable — the contradiction it was blocked on is gone (item 3 above).
> Row 16 (`project.status = "completed"`) is no longer blocked on who owns
> that write — item 4 above settles it — but no unit test covers it yet. A
> live e2e run is still the only instrument for routing-table rows the unit
> suite does not yet cover.

### If you're asked to…

**Change routing.** Edit the `| If research.json has... | Invoke |` table in
`research/SKILL.md` — the source of truth — **and check whether the
`## Direct user requests name a destination, not a shortcut` section contradicts
your change.** That section is a second routing
surface: it takes a user asking for a named downstream skill and sends the router
back through the table anyway. The trigger corpus catches routing
*into* `research` from the description, but not the internal routing table; a
live e2e run is still the only instrument for table changes. Name the fixture
you ran in the PR, or say you ran none.

**A row spelled `@plugin:<name>` is an agent spawn, and the compliance
detectors need no edit for it.** They credit a guardrail arm on either route: a
`Skill` call naming it, or a typed `Agent`/`Task` spawn whose `subagent_type`
(plugin namespace stripped) names it. So flipping a guardrail row from a skill
to its agent, or converting another guardrail skill, keeps compliance green as
long as the agent carries the arm's name. Adding the agent file still needs its
name in `DEDICATED_AGENT_NAMES` (`eval/harness/harness/skill_invocation.py`),
whose guard test goes red until it is there. An untyped spawn is still a bypass —
the rule and its reason are in `docs/specs/guardrail-enforcement-spec.md` §2.

The runlog CI gate now applies to `research` (armed by adding
`eval/tests/unit/research/`). `forget-and-rederive` remains exempt
(`RUNLOG_GATE_EXEMPT_SKILLS`) because it still has no unit suite.

**Add a sub-skill to the loop.** It needs a routing row *and* a `description`
that doesn't collide with an existing skill's (§3.2). Check the negative routing
tests in the unit corpus — but know what they pin. **A negative test pins
*triggering*: "utterance U must land on skill B, not skill A."** It says nothing
about the routing table, which runs *after* `/research` has already been
selected. And `check_negative_reciprocity.py` skips any edge whose target has no
`eval/tests/unit/<target>/` directory, so routing *into* a skill is pinnable
only once it has a suite. `research` now has one, so edges into it
are now visible to the reciprocity lint.

**Fix a skill that isn't triggering.** First work out **which binding missed** —
they have different fixes, and only one of them is a description problem.

1. **Did the user go through `/research`?** Then the **routing table decides
   first** (`| If research.json has... | Invoke |`) — check whether any row's
   state condition matches, whether an earlier row shadows it, and whether
   `## Direct user requests name a destination, not a shortcut` re-routed a
   direct request. The trigger corpus covers routing *into*
   `research`, but not the internal routing table; a live `make e2e-run`
   is the only instrument for table changes. The sub-skill's `description` is
   still in play as the *tiebreaker*: the table explicitly says to "defer to each
   sub-skill's own 'Use when' guidance when state is ambiguous," and that text
   lives in the description frontmatter.
2. **Did the user address the skill directly?** Then it *is* the `description`
   (§3.2). Add the missed utterance to `eval/tests/unit/<skill>/` as a trigger
   query **first** — `make optimize-skill SKILL=<name>` builds its query set from
   that corpus, and **refuses to run** when that set has no positives (it used to
   report a pass without scoring anything). It makes real paid model calls, is not
   in CI, and only *proposes* text you then apply by hand.

   **`make optimize-skill` reaches exactly one of the 32 routing targets.**
   `build_eval_set.py --skill <name>` exits `ERROR: no skill` unless
   `plugin/skills/<name>/` exists, so it cannot be pointed at `agents/<name>.md`;
   of the two skill directories left, only `research` has trigger queries. Its
   runner credits a trigger only on a `Skill` or `Read` call naming the target
   and returns *not triggered* on any other tool, an `Agent` spawn included, so
   pointing it at an agent would score every correct hand-off as a miss.

   **The instrument for an agent is a routing negative**, not the optimizer: a
   test with a `user_message`, no `grade_on_invariant`, and a
   `negative.correct_skill` naming the agent asserts that the utterance routes
   there, and the harness resolves an agent file as a valid target. Its message
   must be one the agent can act on (for an agent that acts on a person, the
   message names one): the harness stubs the spawn, so a hand-back the agent
   would return is never seen. A message naming no person and no edit is
   correctly answered with a clarifying question, not a hand-off, so it is not a
   routing negative.
   `research`'s suite hosts them (`eval/tests/unit/research/route-agent-*.json`),
   because a message the main thread should hand straight to an agent must not
   enter `research` first. A negative that sets `grade_on_invariant` is not one:
   `grading_mode_for` resolves that flag *before* the routing branch, so its
   verdict is the tag-gated invariant validator alone and the hand-off is never
   checked. Add a missed utterance as a routing negative first, and diagnose the
   delegation before editing any description. A miss is recorded, not edited
   away: run new routing negatives on their own first, in a scratch run that is
   never committed; delete any that misses and post its per-run results where
   that agent's triggering is tracked; then commit the suite run with the rest.
   Never mark one `xfail`, widen its `correct_skill`, or add `grade_on_invariant`
   to make it pass.
3. **Did it trigger and then do the wrong thing?** That is not a triggering
   failure — classify it with §3.6.

Triggering is lane 5 in §3.6: it never fixes a body, and a body edit never fixes
it.

---

## 5. Capability binding — who may call what

Three surfaces declare this, and **they bind differently.** Confusing them is
the most expensive mistake in this layer, because two of the three fail
*silently*.

| Surface | Spelling | Binds in production? |
|---|---|---|
| Skill `allowed-tools:` | **bare** (`research_query`) | **No** — neither production path nor the unit harness narrows per skill. The field is a grant, not a restriction. Advisory only: the `test_tool_allowlist` validator warns on undeclared calls. |
| Agent `tools:` | **spelled under all three registrars**, matched exactly | **Yes** — a tool omitted from it is absent from the agent even under `bypassPermissions` (measured, §5.2). This is the whole of an agent's capability boundary: `disallowedTools:` was deleted from all five agents on 2026-08-30, because every deny restated the omission above it. |
| `PreToolUse` hook | n/a — matches on tool name + input | **Yes** — and it carries more than the raw-write lockdown: it also routes `research_append` by **caller identity** (§5.4), which is the only surface that can restrain the main thread. Neither harness loads the plugin's `hooks.json`, but both harness hooks **import its predicates**, so the rules bind in all four environments (§5.4). **Measured in one of the four**: `make hook-smoke` (§9.1) drives the hosted SDK loader end to end and requires the guard script's own deny text back. Cowork, where this hook is the *only* guardrail, was probed live on 2026-07-30 (§5.4, ADR-0005) — with a broader matcher and only for `Write`/`Bash`, before the `research_append` arm existed (2026-08-21). That arm is still unmeasured there and it stays on the `nothing-checks` register. |

### 5.1 Skill `allowed-tools` — declarative everywhere

A skill lists the MCP tools it calls **by bare name**. The unit harness grants
every registered MCP tool to every skill, matching production.
`allowed-tools` is a grant — "tools Claude can use without asking permission" —
not a restriction; the field that removes a tool is `disallowed-tools`, which no
skill declares. Deriving a deny list as the complement inverted the field's
documented meaning.

**Still declare accurately.** The `test_tool_allowlist` validator warns on
undeclared calls (advisory, not gating), and the gap between a skill's own
declaration and its agents' union is exactly what the per-context policy uses to
tell a legitimate direct call from a boundary violation.

### 5.2 Agent frontmatter: spelled per registrar, exactly matched

*(Imperative owned by `CLAUDE.md` § "Dual-spelled tool names".)* Every MCP tool
in an agent's `tools:` — and in a `disallowedTools:`, if one ever comes back — appears **three times**:

```yaml
- mcp__genealogy__record_read                            # harnesses, .mcp.json, hosted web
- mcp__remote-devices__Genealogy_Research__record_read   # Cowork via the remote-device bridge
- mcp__Genealogy_Research__record_read                   # Cowork, bare display_name spelling
```

The MCP server's name belongs to whoever registers it, and the plugin — which
ships into the VM — cannot control that choice. `.mcp.json`, both harnesses, and
the hosted control plane register it under `genealogy`. Both Cowork forms derive
from `manifest.json`'s `display_name` (`Genealogy Research` → `Genealogy_Research`);
only the bridged form is namespaced under `remote-devices`. **Which spelling a
Cowork session exposes has been observed to move:** three censuses found every
tool under the bridged `mcp__remote-devices__Genealogy_Research__` spelling with
the bare `mcp__Genealogy_Research__` spelling absent — macOS and Windows on
2026-08-15, and a second Windows session on 2026-08-19 — yet an earlier census
recorded the bare spelling live on 2026-08-04/05, refusing `record-extractor` with the bridged
spelling unrecognized. The registrar moved between those dates (or the configs
differ in a way nobody has identified — same conclusion). **Run mode is a
per-task setting the plugin cannot see, and the exposed spelling is not stable
over time**, so all three must be present.

Entries are matched **exactly** — no prefix fallback, no inherit-on-miss. When
*every* entry misses, the runtime refuses to spawn the agent at all ("would be
spawned with zero tools — refusing"). That is how the first two agent-frontmatter
changes broke all three
then-existing agents in Cowork **while CI stayed green**: they were qualified
against the harness's arbitrary dict key rather than the product's name. The
bare `display_name` registration repeated the shape one registrar later — that spelling was missing,
`record-extractor` was refused outright with all 16 of its entries named
unrecognized, and the lint agreed with the omission because it derived its expected
prefixes from the two registrars we knew about. (An agent that declares the
built-in `Read` bare is the exception: `Read` always resolves, so it spawns
holding that alone rather than be refused. Today that is `proof-conclusion` and
`research-exhaustiveness`; every other agent, `gps-mentor` included, is MCP-only
and a registrar miss refuses it.) Listing every
spelling is safe because unrecognized entries are ignored so long as one resolves.

**`disallowedTools:` was never the load-bearing layer — and this half of the
page was wrong until it was measured.** This file, `CLAUDE.md`,
ADR-0004, ADR-0006, ADR-0011, two specs, the packaging test and three agent
bodies all said "a deny binds even under `bypassPermissions`; an omission alone
is not." Seven of them cited the birkeland lane breach for it,
which says nothing about `bypassPermissions`, denies, or omissions. Probed
2026-08-30 against Claude Code 2.1.220 / SDK 0.2.128 (`make
probe-agent-binding`, reproduced twice; re-run 2026-10-20 on 2.1.294 / SDK 0.2.165
and 2026-10-22 on 2.1.308 / SDK 0.2.172, same result): under `bypassPermissions` **both**
bind. A tool merely omitted from `tools:` is absent from the agent, exactly as a
denied one is. So the omission is what kept `record-extractor` (since retired) off the broad
`research_append`, and its deny restated that rather than being the last line.

**So all five deny blocks were deleted on 2026-08-30.** Every one named a tool
already absent from its agent's `tools:`, which makes it a restatement, and 83
lines of triple-spelled YAML that a reader has to check against the list above
it. **To take a capability away from an agent, remove it from `tools:`.** The
regression a deny insured against — someone later adding the tool back — is
caught by the permission snapshot in `agent-tool-names.test.ts`, which fails on
any change to an agent's list.

Re-adding one is allowed and needs a reason the omission cannot serve; a test
asks for it. Two rules bind any deny that returns. It needs all three spellings,
since one naming a single spelling binds nothing under the others. And **it must
never name a tool the same agent grants** — the deny is applied *before* the
zero-tools spawn check: the probe's arm B granted one tool under all three
spellings plus `ToolSearch`, denied that same tool, and the runtime refused the
agent outright — "would be spawned with zero tools — refusing. Its tools list
resolved to nothing: unrecognized [ToolSearch]", naming only the built-in,
because the deny had already removed the three MCP entries. An agent that
grants exactly one tool is one entry from that shape. Guarded by the
"never denies a tool it also grants" case in `agent-tool-names.test.ts`, which
is pinned synthetically because no agent ships a deny for it to fire on.

**One cost, accepted.** `check_rubric_tool_drift.py` asks whether a tool named
in an agent body appears in either list, and `disallowedTools:` was doubling as
the marker for a deliberate "you do NOT have this tool" mention. Removing the
denies took that marker away, increasing its agent-body warnings (run
`python eval/harness/scripts/check_rubric_tool_drift.py` for the current
count). It is warn-only and does not block a build; known false positives
are handled by the `SUPPRESSIONS` list in the script.

**Two standing prohibitions:**

- **Never grant a server-level prefix** (`mcp__remote-devices`). That namespace
  also carries `device_bash`, `device_commit_files`, and `project_memory_write`
  — it would hand a read-only agent shell access to the host.
- **Never hardcode a qualified name in a `ToolSearch` query.** Search by bare
  name (`query: "+research_append"`), which matches whatever prefix the session
  exposes. `select:mcp__genealogy__…` resolves to nothing under either Cowork
  spelling — bridged or bare.

Built-in tools (`Read`) stay **bare** in agent frontmatter. Skill
`allowed-tools` stays **bare** everywhere.

All of this is CI-linted by `tests/packaging/agent-tool-names.test.ts`, which
derives the bridge prefix from `display_name` (so an extension rename fails
loudly in CI) and asserts all five registration sites still agree on `genealogy`.

**Agents do not spawn agents.** When a request belongs to another agent, the
agent hands it back: it names the owning agent in its caller-facing return
lines (never in the researcher-facing `next_step`) and the main thread spawns
it, so every spawn stays one level deep (lead ruling 2026-09-23). The same packaging test
fails any agent whose `tools:` grants `Task` or `Agent` unless it is on its
`SPAWN_ALLOWED` list, which is empty and takes a lead ruling to extend.

The capability exists if that list ever needs it. `make probe-agent-nesting`
(2026-09-23, Claude Code 2.1.220, SDK 0.2.128, hosted loader):

| grant in the driver's `tools:` | depth-2 spawn | tool actually called |
|---|---|---|
| `Task` | yes | `Agent` |
| `Agent` | yes | `Agent` |
| both | yes | `Agent` |
| neither (control) | no | — |

`Task` is an alias for `Agent`, so either grant binds. The SDK streams **no**
depth-2 messages: what the nested agent did reaches the caller only through its
result text, so a harness cannot inspect it. **Cowork and depth 3 are
unmeasured.**

The record-extraction shape was measured directly (`--arm extractor-parallel`):
a driver holding only `Read`, `ToolSearch` and `Agent` spawned three real
`record-extractor`s in one message with `run_in_background: false`. They ran
concurrently, all three sources and 53 assertions landed with distinct ids, the
wall-clock was 694 s against ~1,419 s back to back, and the main thread received
626 characters. A background spawn is killed when the driver returns, so the
driver must wait.

> **Correction to three comments in the code (verified 2026-08-02).**
> `ENABLE_TOOL_SEARCH=true` **enables** deferred/tool-search mode. It does *not*
> eager-load schemas. Confirmed against the installed CLI (v2.1.220; on 2.1.294 a
> hosted session's first request still offers `ToolSearch` and only the `ALWAYS_LOAD`
> schemas, `apps/server/dev/probe_session_start_cache.py`, 2026-10-20): a truthy
> value (`true|1|yes|on`) turns tool search **on**; `auto` / `auto:N` is adaptive;
> a **falsy** value (`false|0|no|off`) is what turns it **off**. Critically,
> **unset also means on** — deleting the variable does not eager-load anything.
> (It is additionally forced off on a non-first-party `ANTHROPIC_BASE_URL`, on
> Vertex, and under `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`.) **Five sites
> described the opposite and have been corrected** — the
> three harness/hosted comments plus `CLAUDE.md` and this repo's own packaging
> test. The flag **values** are unchanged: on everywhere by default. Both eval
> harnesses take an experiment-only off switch, `--no-tool-search` (`make e2e-run`
> / `make eval-skill` with `TOOL_SEARCH=0`); an e2e run made with it must go to a
> `RUNLOG_ROOT` outside `eval/runlogs/e2e/` (the harness refuses, CI rejects a
> commit), and a unit run made with it is a `scratch_` log.
> `eval/harness/e2e/mcp_health.py`'s mid-run backstop *depends* on deferral being
> on and is inert under the switch. What off costs against on is recorded in
> `docs/plan/cost-latency-10x.md` §5 once measured (T1.7). The
> repo's own data corroborates the flag being live: ToolSearch is a steady few
> percent of all tool calls across the committed e2e corpus *while the flag is
> set to `true`*. This does not change the bare-name rule above, which is
> correct either way.
>
> **Exception: `ALWAYS_LOAD` (`src/tool-schemas.ts`).** Those tools carry
> `_meta: {"anthropic/alwaysLoad": true}` in `tools/list`, which the Claude Code
> CLI honors under any server name (verified on 2.1.139, 2.1.220 and 2.1.294; unverified in
> Cowork). The set is sized from the September e2e corpus. 76 of 82
> `research_append` re-loads follow a `compact_boundary`, which is consistent with
> compaction dropping a ToolSearch-loaded schema. An always-loaded one is not
> dropped.
> `record_search` stays deferred, because its 18.5 KB schema costs more than the
> calls it would save. **The unit harness still defers the set**, because
> `mock_mcp.py` copies only `name`/`description`/`inputSchema` into its catalog
> and the SDK's `@tool` cannot emit that `_meta` key. So `make eval-skill`
> diverges from production here. Nothing on the unit plane grades ToolSearch
> counts.
>
> **Read-only tools run side by side: `READ_ONLY` (`src/tool-schemas.ts`).**
> Those tools carry `annotations: {"readOnlyHint": true}` in `tools/list`, which
> the Claude Code CLI reads as concurrency-safe (verified on 2.1.139, 2.1.220 and
> 2.1.302), so several in one assistant message run at once. A tool belongs in the
> set when concurrent calls cannot corrupt project state and their order does not
> matter: a pure read, or a read that only stages its own result file, appends a
> log line, writes `external-collections.json` under `withProjectLock`, or
> rewrites its own retained scan under `images/`. Every other tool —
> anything that writes `research.json` or the tree, or whose effect a later call
> in the batch can depend on — stays serial: it runs alone, in order, after the
> calls before it finish. `tests/packaging/read-only-tools.test.ts` pins the set
> and refuses a writer in it. The unit harness stays serial, since `mock_mcp.py`
> copies no annotations; whether Cowork's bridge passes them on is unverified.

### 5.3 Capability restriction by tool identity

Where a boundary must hold against a **misdirected caller**, this system narrows
the *tool*, not the prompt.

`extraction_append` is `research_append` restricted to the two extraction
sections (`sources`, `assertions`) — same implementation, gated
by a **second function parameter** (`researchAppend(input, { allowedSections, toolName })`)
that a tool caller structurally cannot reach, because dispatch builds only the
first argument from tool input. Since 2026-10-20 the lane is chosen per call,
not per tool. A separate `plan_items`-only call completes the plan item behind
an extracted record, and in `personId` mode a `person_evidence`-only call links
the personas of a person's attached records, and of their relationships'
records, to the tree persons who attach them as unchecked candidates. Code
composes each op whole, as it does the `extracted_for_question_ids` growth a
re-found record gets, so no input field reaches any of them (ADR-0006, amended
2026-10-20 and 2026-10-30).

`evaluation_append` is the second variant: `research_append` restricted to the
single `evaluations` section, held only by the `gps-mentor` agent — the most
prompt-exposed agent in the system. Unlike `extraction_append` it has no bespoke
input surface; the mentor supplies an ordinary `evaluations` append and the lane
gate forces the section (`research-append-tool-spec.md` §12).

The pattern comes from an observed failure: a delegation message prompted the
extractor past its prose lane and it fabricated a match score. The analysis:

| Lane | Holds? | Why |
|---|---|---|
| Prose in the agent body | **No** | a caller can prompt past it |
| A parameter on the tool input | **No** | the caller supplies the input |
| **Tool identity** | **Yes** | the agent's frontmatter omits the broad writer *and* denies it under all three spellings |

Full rationale and error contract: `research-append-tool-spec.md` §11.

> **Identity scoring is enforced at the same boundary.** `research_append`
> refuses a `person_evidence` link to a reachable record persona unless
> `same_person` scored that pairing, and refuses a score on a person minted from
> the record the link cites (`guardrail-enforcement-spec.md` §4). The e2e
> harness hook that measured it before it graduated was retired at harness v9.
> **Read [ADR-0009](adrs/ADR-0009-refuted-agent-design-claims.md) before changing
> the rule**, and satisfy its six named constraints, including **satisfiability**.

### 5.4 The write-lockdown hook

The plugin ships one `PreToolUse` hook (`packages/engine/plugin/hooks/hooks.json`
+ `guard_project_files.py`) and one `UserPromptSubmit` hook, `no_project_route.py`, which
is not a guardrail: it adds two sentences to each Cowork researcher message (with no project,
a request to research a person goes to the research skill; and a source, collection, book or
citation is named only from a tool result) and is silent
wherever `GENEALOGY_HOSTED_PLANE` is set, which both hosted planes set. It is the first plugin
hook that adds context rather than deciding a call. A second `PreToolUse` entry (on
`Agent|Task|Skill`) and a second `UserPromptSubmit` entry run `step_gate_hook.py`, the step
boundary on the connector and in Cowork (`docs/specs/research-step-mode-spec.md`, decision
25); it too is silent under `GENEALOGY_HOSTED_PLANE`. The guard's `PreToolUse` hook, despite this section's name, enforces **five**
rules, not one. Its matcher is
`Write|Edit|NotebookEdit|.*device_commit_files|.*research_append|Agent|Task|.*(…)` — wider
than the file-write tools, because two rules act on `research_append` itself, one
on the delegation tools, and one on the tools only agents hold and the tools the main
thread may never call, which the final `.*(…)` alternative names one by one:

1. **The raw-write lockdown.** Denies raw `Write` / `Edit` / `NotebookEdit` on
   `research.json`, `tree.gedcomx.json`, `starting-tree.gedcomx.json` and
   `external-collections.json` (`PROTECTED_PROJECT_FILES`), matched
   on basename with both path separators handled.
2. **Section ownership by caller.** `owner_denied()` refuses a `research_append`
   op writing a section another unit owns — `OWNED_SECTIONS` reserves
   `proof_summaries` to `proof-conclusion`, `person_evidence` and
   `rejected_links` to `person-evidence`, `namesakes` to `search-records` (with
   `search-images` and `search-full-text` as its co-writers, `SECTION_CO_WRITERS`),
   `evaluations` to `gps-mentor`, `hit_verdicts` to
   `evaluate-search-results`, and `sources` to `citation` (the one agent whose
   `research_append` writes it; `extraction_append` writes it by tool identity),
   `OWNED_DECLARATIONS` reserves
   `questions.search_stop` (any non-null `stopped_because`) to `research-exhaustiveness`, and
   `OWNED_FIELDS` reserves `project.status` to `proof-conclusion`, and
   `OWNED_CLAIMS` reserves a conflict's analytical product — a resolve, a moot,
   or any of its analysis fields set — to `conflict-resolution`, and
   `OWNED_APPENDS` reserves creating a question (`op: "append"` on `questions`)
   to `question-selection`; and `MAIN_THREAD_FIELDS` runs the other way,
   denying `project.objective` to every subagent so only the main thread can
   rewrite it. The five owner maps differ in granularity and key: a whole
   section, a field at a particular claim value, a field on presence alone, a
   claim spread over several fields of one section, and one op on a section. `project` is co-written — `init-project` authors it and any writer
   may refresh `updated` — so only the one field is routed; `conflicts` is
   opened by six skills, so only the analysis is.
3. **The reverse rule.** `AGENT_WRITABLE_SECTIONS` stops every agent that holds
   `research_append` writing *outside* its own set (a test requires the lane),
   added after a measured 2026-08-19 incident in which
   `proof-conclusion` wrote `status: "resolved"` onto a conflict it does not own.
4. **No fork subagents.** Denies `Agent` / `Task` with `subagent_type: "fork"`
   (`DELEGATION_TOOLS`). Every path we test sets `CLAUDE_CODE_FORK_SUBAGENT=0`; this
   deny is what reaches Cowork. Those same paths set
   `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (`"1"` is OFF; a falsy value is
   `forced_on`), but **no hook arm carries that one to Cowork**; whether
   auto-memory writes a file there has not been observed.
5. **No agent's step on the main thread.** Denies a call with no `agent_id` to a
   tool on `AGENT_ONLY_TOOLS` — held by agents, declared by no skill — and names
   every agent that holds it. `MAIN_THREAD_OK` lists the few such tools the main
   thread still needs, each with its reason; both lists are hand-kept (lead,
   2026-10-20) and `plugin-hooks.test.ts` fails when a tool is on neither. A tool
   no agent holds that no step may call on the main thread goes on
   `MAIN_THREAD_DENIED` with its deny text instead: `person_search`, because a
   project starts only from a FamilySearch person ID (lead, 2026-11-24).

Rule 2 is why this layer matters more than any allow-list: **caller identity is
the one thing no `tools:` list can express.** The deny message names the
sanctioned writer tools, and no `stopReason` is set — a denied write is a
recoverable mistake and the turn continues. *(Imperative owned by `CLAUDE.md`
§ "Plugin hooks".)*

**Why a hook and not an allow-list:** allow-lists are **subtractive**. A
per-agent `tools:` list can only narrow what a subagent inherits from the
session, so no allow-list can restrain the **main thread**. A `PreToolUse` hook
is the only instrument that can.

**Why it ships in the plugin:** `hooks=` is an SDK argument the hosted control
plane can set and Cowork cannot be made to. A plugin-shipped `hooks/hooks.json`
binds in **both** — verified live in Cowork 2026-07-30. Cowork runs
the hosted path `bypassPermissions`; a hook binds under both, under either
Cowork `permission_mode` (recorded `"default"`, observed `"auto"` on 2026-10-19, ADR-0005).

Two behaviors of the script that are deliberate:

- It is **stdlib-only and never raises.** Every failure path — unparseable
  stdin, missing fields — falls through to **allowing** the call, because an
  exception here would fail a tool call the user was entitled to make.
- **The hook does not match `Bash`; the file mode does the job.** The guard
  matches on `file_path`, and pattern-matching command text would false-deny a
  legitimate `python script.py research.json > out` while still missing a
  variable-built path — **a false deny is the worse failure mode**. Instead the
  protected files are read-only on disk between writes, and `FsProjectStore` is
  the only layer that unlocks them, so `>`, `>>`, `tee` and
  `open(…, 'w')` are refused by the filesystem. `chmod` first still gets
  through, and so do `sed -i` and `mv` on macOS and Linux. `guardrail-enforcement-spec.md` §6 and §6.1.

Packaging is guarded: `package-plugin.mjs`'s `INCLUDE` must carry `"hooks"`, or
the directory never ships. Asserted by `tests/packaging/plugin-hooks.test.ts`,
which runs the real script.

**Three sibling implementations exist**, in three packages that cannot import
each other — plus a fourth consumer that *can*, and does:

- `packages/engine/plugin/hooks/guard_project_files.py` — ships in the VM
  (Cowork + hosted)
- `apps/server/app/agent/real_agent.py` — the hosted SDK hook
- `eval/harness/e2e/orchestrator.py` — the e2e harness's own hook

`eval/harness/harness/context_policy.py` is the fourth, and it is **not** a copy:
it loads `guard_project_files.py` by path and re-exports the live
`protected_target` and `owner_denied` predicates, because that file is the only
one of the three that is stdlib-only. An imported predicate cannot diverge from
what the plugin ships, which is strictly stronger than a vector-checked copy —
**prefer the import when you add a consumer.**

**A parity test holds the three copies to the same behavior:**
`eval/harness/tests/unit/test_write_lockdown_parity.py` lifts each copy's
constant and predicate out with `ast` and runs all three against one vector set,
so a change landing in one and not the others fails `make harness-test`. It is
vector-driven rather than a string diff, because the three are textually
different by design (the predicate is `protected_target` in one and
`direct_project_file_write` in the other two). It also fails on an
*unregistered* fourth copy, so adding one means adding it to the test.

The unit harness stages **no** plugin `hooks.json` — but that does not mean the
lockdown is absent there. Its own `PreToolUse` hook calls
`context_policy.protected_file_denial`, which wraps the shipped
`protected_target` above and **returns the deny**, so raw writes are refused in
the unit tier too.

`guardrail-enforcement-spec.md` **§6** is the authority on this guardrail; **§4**
is the table of every guardrail's instrument, binding environment, and
enforcing-vs-shadow status.

> **Direction.** Discriminating by *caller* is a hook's job, and **the
> section-ownership half has landed in the shipped hook** — rules 2 and 3 above.
> Do not re-derive that design, and do not describe it as pending. A
> *tool*-level arm shipped too (2026-10-29): the hook denies the main thread
> every tool only agents hold (`AGENT_ONLY_TOOLS`, hand-kept beside
> `MAIN_THREAD_OK`, lead 2026-10-20), naming the agents to delegate to, and both
> harnesses import that map into `context_policy.SUBAGENT_ONLY_TOOLS`. The
> `image_read` arm is the one that stays harness-only:
> `eval/harness/harness/context_policy.py` denies it when `agent_id` is absent,
> and **porting it into the shipped hook was declined by lead ruling on
> 2026-08-17 — declined, not pending.** The live Cowork run that the port used to wait on happened
> (2026-08-15): the router **does** hold `image_read`, and a plugin-hook `deny`
> **is** honoured there. The ruling was that the reachable crash — an image just
> under the 700 KB cap, base64-encoding past the envelope limit — does not
> justify a production rule no CI job can prove binds. Do not re-file it without
> evidence that band is being hit.

### If you're asked to…

**Give an agent a new tool.** Add it to `tools:` under **all three** spellings. Then:

- **A `tools:` entry grants a capability; it does not create a behavior.** The
  agent will not call a tool its body never tells it to call. `record-extractor`
  (since retired) held `place_search` and `place_search_all` from 2026-07-12, under two
  spellings from 07-18 and all three from 2026-08-05, while its body told
  it to *omit* `standard_place` — dead grants that every lint
  passed. **Every tool addition is two edits: the frontmatter, and the
  instruction in the body that makes the call happen.**
- **A writer tool also needs the ownership manifest.** Name the agent in
  `agentCallers` (with the tool in its `tools`) on every row that tool reaches,
  and give an agent that gains `research_append` an `AGENT_WRITABLE_SECTIONS`
  lane in `hooks/guard_project_files.py`. `ownership-manifest.test.ts` and
  `plugin-hooks.test.ts` fail until both are done.
- **A tool no skill declares needs a main-thread decision.** Add the agent to its
  `AGENT_ONLY_TOOLS` entry in `hooks/guard_project_files.py`; for a tool new to
  agents, put it there and in `hooks.json`'s matcher (the main thread is denied
  it), or in `MAIN_THREAD_OK` with the main-thread call that needs it. Never
  derive the list (lead, 2026-10-20). `plugin-hooks.test.ts` fails until it is
  done.
- `tests/packaging/agent-tool-names.test.ts` checks the spelling and cannot see
  the body. **No CI job checks that the tool actually binds at runtime** (§9.4);
  `make agent-smoke` verifies name resolution only, and `make
  probe-agent-binding` verifies binding but is a live billed probe, not a check.
- **Never grant `Task` or `Agent`.** An agent hands work back by naming
  the owning agent in its return, and the main thread spawns it; the packaging test
  fails the grant (§5.2). `make probe-agent-nesting` is what shows a spawn grant
  binds in the hosted loader, if a lead ruling ever allows one.
- **Do not add a `disallowedTools:` block alongside it.** No agent ships one; a
  tool in both lists is denied, and the deny is applied before the zero-tools
  spawn check, which can make the runtime refuse the agent — see §5.2.
- **Rebuild only where it matters.** The unit harness and Claude Code read your
  working tree — no rebuild. Cowork runs the uploaded `.zip`: `make plugin`, then
  **remove the old plugin before uploading the new one** (Customize → Plugins → Yours),
  then fully quit and reopen Claude Desktop.
  Full table: `docs/skill-lifecycle.md` → "Rebuilding and reinstalling", which
  opens by calling this "the single most common way to spend an hour testing a
  fix that was never loaded."

**Restrain something.** Pick the layer by *who* you are restraining: a subagent →
its `tools:` — omit the capability — or a narrowed tool (§5.3); the main
thread → a `PreToolUse` hook (§5.4); a cross-turn invariant → the tool contract
(§3.1). **An allow-list can never restrain the main thread** — it can only
subtract from what the session already holds. Record the new guardrail's
instrument and its enforcing-vs-shadow status in
`guardrail-enforcement-spec.md` **§4**.

**Change `PROTECTED_PROJECT_FILES`.** Change **all three**:
`packages/engine/plugin/hooks/guard_project_files.py`,
`apps/server/app/agent/real_agent.py`, and
`eval/harness/e2e/orchestrator.py`. `make harness-test` fails if you miss one
(`eval/harness/tests/unit/test_write_lockdown_parity.py`) — and fails again if
you add a fourth copy without registering it there.

**Add a hook.** Register the matcher in `packages/engine/plugin/hooks/hooks.json`
— that is the step that matters. (`INCLUDE` in `package-plugin.mjs` already
carries `"hooks"`, so the directory ships; a script not named in `hooks.json`
does not run.) The script is stdlib-only Python, no network, and **must never
raise** — every failure path falls through to allowing the call. Model it on
`guard_project_files.py` and extend `tests/packaging/plugin-hooks.test.ts`, which
runs the real script. Then run **`make hook-smoke`** (§9.1): `plugin-hooks.test.ts`
proves the script *decides* correctly, and nothing else proves a runtime *binds*
it — which, because the script must never raise, fails silently. `hook-smoke`
probes `PreToolUse` binding only. **Both hooks are now measured in Cowork on Windows
(44f98b58, 2026-11-09–10):** `PreToolUse` binds — a built-in Read of
`research.json` was refused in a fresh folder; `UserPromptSubmit` binds and its
`additionalContext` reaches the model — the routing text was quoted verbatim on 3/3
probes. A 2026-11-05 negative (no blocking seen) is unexplained — no build was recorded.

> A plugin hook binds in Cowork and the hosted path and in **neither harness**.
> All three of the unit harness, the e2e harness, and the hosted control plane
> pass their *own* `hooks=`. If the guardrail must hold in an e2e run or in
> production, port it there too — and give the copies a parity test, the way
> `PROTECTED_PROJECT_FILES` has one (`test_write_lockdown_parity.py`, which fails
> on an unregistered fourth copy).
>
> **Two things this blockquote used to say are no longer true.** The unit
> harness's hook is not bare: `context_policy.py`'s `protected_file_denial`
> *imports* `guard_project_files.protected_target` from the shipped script — an
> import, not a copy — wired through `skill_runner.py`'s `pretool_hook`. And the
> raw-write rule is not the only one covered: the e2e harness has called the
> shipped `owner_denied` since 2026-08-23 and the unit plane since 2026-09-02, so
> the caller-ownership rules are covered too (§5.4, and
> `guardrail-enforcement-spec.md` §4). What is still uncovered is *binding*, in
> every environment but the hosted one.
>
> **One `UserPromptSubmit` sentence does reach both harnesses.** They bind
> `context_policy.sources_note_hook`, which adds `no_project_route.SOURCES_NOTE` (imported,
> not copied; `test_sources_note_hook.py`) as context on each user message, as Cowork does.
> They do **not** add the hook's routing sentence. It is message context rather than the
> system prompt because, as the harnesses' whole (otherwise empty) system prompt, it read as
> an identity and broke routing: `ut_research_027` passed 1 of 5 that way, 4 of 5 without it
> (measured 2026-11-02).

---

## 6. State

### 6.1 The persisted locations, all in the project folder

**There is no host-side store.** Cowork sessions are ephemeral; only the project
folder persists. There is no `~/.cowork-genealogy/` to write to.

The three the model co-edits or triages from:

| Location | What |
|---|---|
| `research.json` | the research document — questions, plans, log, assertions, conflicts, proofs, researcher profile |
| `tree.gedcomx.json` | the simplified GedcomX tree |
| `results/<log_id>.json` | search-result sidecars — raw payloads kept out of `research.json` so the co-edited file stays lean |

Plus host-written bookkeeping the model never serializes, which is what makes it
trustworthy rather than merely present:

| Location | What |
|---|---|
| `results/.staging/<uuid>.json` | a search response staged by its producer, pending `research_log_append` finalizing it; or an acquisition read (`record_read`, `image_transcribe`, `person_read`), finalized when it is logged with its ref, as `extraction_append` does for the read it extracts from; `project_create` reads the `person_read` one, which is never logged. 24h TTL. |
| `results/.scores/<sha256(record_id)>.json` | the `same_person` attestation: every score the tool actually computed, keyed by (record, assertion, tree person), so a `match_score` on a link can be checked against a call that happened. Each entry names its `scorer` (`familysearch` or `service`) and `model`. No TTL. |
| `images/`, `results/match-scores.jsonl` | retained page scans; `rank_search_matches`' append-only calibration trail, each line naming its `scorer` and `model`. |
| `results/image-browse.jsonl` | the image cap's log: one line per distinct `imageId` first read through `image_read`, `image_transcribe` or `volume_bisect`, so the 20-per-group cap survives a restart (`image-transcribe-tool-spec.md` §5.8). Append-only, best-effort, no TTL. |
| `external-collections.json` (project root) | FamilySearch's curated external collections per place, written by `external_links_search` given a `projectPath`, read back by `research_query` (`external_collections`) and `project_context`, enforced by `research_append`, `build_external_search_url` and `research_log_append` (each refuses a collection it does not hold), and shown in the viewer's Collections section (Electron `project:collections-updated`; hosted and proto `document_updated` named for the file) and on the connector case file's Sources page, in the Other websites group, one closed list per place that has any rows. At the root rather than in `research.json`, because the hosted viewer re-sends `research.json` whole on every write. Not schema-validated (API data); raw writes denied like the two project documents (`external-links-search-tool-spec.md`, "Stored list"). |

**The dot-directories are load-bearing, not cosmetic.** The validator's orphan
check lists `results/` non-recursively and errors on any top-level `*.json` no
log entry references, so anything under `results/` that is not a finalized
sidecar must hide in a dot-segment. The same asymmetry bites the hosted viewer
from the other side: its watcher walks the project recursively while its
hydration snapshot does not, so `_emit_change` filters dot-segments or it
broadcasts a `sidecar_updated` naming a log id that does not exist.

The two documents and the sidecars are **written by different mechanisms**, and
conflating them is the easy mistake. The documents go through validating writer
tools called by the model. A **sidecar is staged host-side by the search tool
that produced it** — `record_search` and `fulltext_search` write their payload
into `results/.staging/` and return a
handle plus a **reduced** inline copy, which `research_log_append` later
finalizes. The reduction differs by tool: `record_search` drops `gedcomx`,
`collectionUrl`, and empty `treeMatches`, hoists `collectionTitle` into a
response-level map, and de-duplicates `events`; `fulltext_search`, on every
answer whether staged or not, drops `textDocument`, caps its `names`, `places`
and `dates` lists and records their full counts, cuts them further while the
page is over `TOOL_RESULT_CHAR_BUDGET`, and hoists `collectionTitle` into a
`collections` map (`fulltext-search-tool-spec.md`, "Answer compaction"); both leave
name/date/place stubs for triage. `external_links_search` stages nothing since
2026-10: its durable copy is `external-collections.json` (above). **The full payload travels
search tool → disk → log-append and never round-trips through the model**
(`search-result-staging-spec.md`).

Both per-row reductions live in `src/utils/staged-compaction.ts` rather than
inline in their tools, because **the eval harness runs the same functions.**
`mock_mcp.py` serves a canned response and then calls the compiled
`stageSearchResults` and compactor, so what the agent sees in a unit run is the
slimmed shape production sends. Restating a reduction in Python instead is how
both tools came to serve the eval a field production strips — and a skill was
left triaging on `textDocument`, which no staged result carries, while every run
that graded the triage passed. **Add a post-staging transformation to a search
tool and it belongs in that module**, so there is no second copy to drift.

### 6.2 Writes go only through validating writer tools

`research_append` (and its lane-scoped variants `extraction_append` and
`evaluation_append`, §5.3),
`research_log_append`, `tree_edit`, `tree_correct`, `merge_tree_persons`,
`tree_forget`, and `materialize_facts` each **validate the whole project in
memory and block only on errors the call itself introduces** — pre-existing
schema drift in a section the call does not touch is demoted to a warning rather
than freezing the write (`validation/introduced-errors.ts`); a call that
introduces an error still writes nothing. **One exception, and it is the only
one:** `research_append`'s assertion-`update` op also rewrites the tree fact
that assertion minted, and a rewrite that fails validation is rolled back and
degraded to a warning rather than refusing the assertion correction, which is
the legitimate write the caller asked for. So that call writes `research.json`
and not the tree. The `primary` clear (Decision 34 of
`docs/plan/conclusion-tree.md`: `primary` comes off a fact whose covering claim
the call lowered or removed) rides the same write and rollback, re-run on the
restored facts. `tree-materialization-spec.md` §4.4 says why refusing would be
wrong. The tools assign all ids; callers never predict them.

`validate_research_schema` is a read-only check for files touched *outside* the
writer tools. Defensive validate passes between writer-tool steps are explicitly
**redundant**. The §5.4 hook backs this rule mechanically.

### 6.3 Reads are projections, never whole-file `Read`s

Two read-side tools exist so the model never re-ingests a monotonically growing
JSON document to answer a small question:

- **`project_context`** — a compact orientation snapshot for fresh-context agents.
- **`research_query`** — filtered section reads, for routing and review.

The principle, from `project-context-tool-spec.md`: the writer tools removed
"re-serialize large JSON to write"; the projection tools remove "re-read large
JSON to think." **Never design a flow that hands the LLM a large document to
edit and re-emit.**

> **Today:** `research_query` returns a page per call (at most 50 items, and
> within the 40,000-character tool-result budget) with a `truncated` flag and a
> `nextOffset` to pass back as `offset`, and covers
> **14 of the 17** `research.json` sections — missing `project`,
> `researcher_profile`, and `warning_justifications`. On the tree side,
> `project_context` returns a fixed projection of tree persons (id, name, gender,
> one-hop family) — by default the subjects and their one-hop family, every person
> under `include: ["persons"]` — but there is **no query surface over `tree.gedcomx.json`** the way
> `research_query` gives one over `research.json`.
>
> **That gap is not why `Read` cannot be revoked, and the arithmetic matters
> before anyone builds a `tree_query` to close it.** Across the 8 e2e runs since
> 2026-08-01, `Read` was called 154 times: **62** of those read a skill's own
> `references/*.md`, which *no* projection tool replaces; 46 read `research.json`;
> and **36 — 23% — read `tree.gedcomx.json`**. A tree projection surface reclaims
> that 23%, not "most of it," and `Read` stays regardless because skills read
> their own reference files through it.
> **Direction.** Both halves shipped. The tool half made items 51+
> reachable via `offset`, closing the "no way to fetch past 50" correctness bug at
> the tool. The **skill half** taught the consumers to page:
> `research/SKILL.md` and `agents/proof-conclusion.md` both check `truncated` and
> page with `offset`. The latter's "collect every assertion" gate had under-read
> (it once saw 50 of 57). **If you consume `research_query`, check the
> `truncated` flag and page with `offset`** — a skill already ignored truncation
> once. The projection tools *are* being adopted: over the whole 145-run corpus
> `Read` still leads (4,730 calls against 637 `research_query` + 450
> `project_context`), but in the 8 runs since 2026-08-01 **`research_query` (213)
> has overtaken `Read` (154)**. Eight runs is thin — do not quote it as a trend —
> but "`Read` is the most-called tool" is no longer safe to state flatly.

### 6.4 The casing seam

Two conventions, split on a deliberate line — **not an inconsistency to fix.**
*(Imperative owned by `CLAUDE.md` § "Identifier casing".)*

- **API/wire surfaces are camelCase.** MCP tool parameters (`birthPlace`,
  `personId`), `~/.familysearch-mcp/config.json` keys, and the upstream **full**
  GedcomX from FamilySearch.
- **Persisted project documents are snake_case.** `research.json` and the
  **simplified** GedcomX (`assertion_id`, `couple_relationship`).

The MCP tool boundary is the seam, and it is exactly where every payload is
validated — input schemas on the way in, `validate_research_schema` with
`additionalProperties: false` (plus the closed per-object field allow-lists in
`src/validation/tree-shape.ts`) on the persisted side. **That strict validation
is what makes the split safe:** a casing slip fails loudly instead of silently
corrupting state. `src/utils/gedcomx-convert.ts` pays the rename cost once, in
tested code behind a spec.

The thing to avoid is mixing both conventions **within a single co-edited
document** — never mixing them across the repo, which is intentional.

### 6.5 State reaches the prompt too

Both skills carry a `**Narration:**` line near the top of the body —
directly after the frontmatter for `forget-and-rederive`, right after the
title heading for `research` — instructing Claude to read
`researcher_profile.narration_guidance` from `research.json` and apply it as that
invocation's narration style. The `init-project` agent writes the profile at
project creation as fixed values and asks only the research objective — it
**never blocks** waiting for it.

It exists because of the same constraint as §3.3: with no plugin-level
`CLAUDE.md` auto-load and no shared reference loading, a cross-cutting
instruction has nowhere to live but each `SKILL.md`. So the *instruction* is
duplicated and the *value* it reads is centralized in project state.

### If you're asked to…

**Add a field or section to `research.json`.** Seventeen sites, the last seven
only for a new section or a field holding tree person ids — and **four of them
(8, 11, 14 and 17) are checked by nothing**, two more (15 and 16) only in part,
while 2 is checked only for closed-enum values. *(Unprefixed paths are under
`packages/engine/mcp-server/`. The eval CRUD UI carries a parallel scenario
viewer, `eval/app/components/scenario/`. Its **types** are no longer a site:
`lib/schema.ts` re-exports `@genealogy/schema`, so site 5 covers it and
`pnpm turbo run typecheck` compiles it. Its **section components** still are —
a hand-maintained subset of `packages/viewer-ui/src/components/sections/`,
reached by no check, which is the parallel of site 7 for that app. One half of one shared
component is the exception: `eval/app/tests/unit/statusBadgeParity.test.ts`
fails when a status viewer-ui colours is one this tree renders gray. Its
sibling `statusLabelMap` has no counterpart here and is pinned by nothing, so
the same value reads "not proved" in this viewer and "not established" in the
product one.)*

| # | Site | What catches a miss |
|---|---|---|
| 1 | `docs/specs/schemas/research.schema.json` | `make engine-test` |
| 2 | the prose table in `docs/specs/research-schema-spec.md` (and `simplified-gedcomx-spec.md` Section 5) | `make engine-test` (`enum-drift.test.ts`) — closed-enum value rows only; the field tables and prose descriptions stay unchecked |
| 3 | `src/validation/validator.ts` `RESEARCH_SHAPES` (hand-maintained — it does **not** load the JSON Schema); for a new section also `ID_PREFIXES` and the section's own `validate*` pass | `make engine-test`; the `validate*` pass, only one rule: an optional field the schema types without a null branch must be refused when null, derived from the schema by the "null on an optional, non-nullable property" table in `tests/validation/validator.test.ts`. The pass's other checks are pinned by nothing |
| 4 | `packages/schema/schemas/research.schema.json` | `make harness-test` — held **byte-identical** to site 1 (and every schema) by `test_schema_mirrors.py`, which loops both trees |
| 5 | `packages/schema/src/index.ts` — the TS `interface` | field **names and optionality** (schema `required` vs the TS `?`, both directions) for the `$defs` and the two document roots, via `make test-js` (`packages/viewer-ui/src/__tests__/schema-interface-drift.test.ts`); still unchecked — the *value types* (`\| null` nullability, a closed enum typed as `string`) and the three interfaces mirroring inline `items` objects, which neither half of that lint reaches. One value-type constraint is now held, by a type-level assertion in that package's own `tsc` rather than by this lint: `Plan.items` is a non-empty tuple, mirroring the schema's only property-level `minItems` (`packages/schema/src/type-assertions.ts`) |
| 6 | `src/tools/research-append-examples.ts` — the worked-example registry; the section's `DEF_FOR` row in `tests/packaging/research-append-examples.test.ts` | `make engine-test` requires an example for every `RESEARCH_APPEND_SECTIONS` section and a `DEF_FOR` row for every example, checks each against the schema, and round-trips every registry example through `research_append` (`SECTIONS_WITH_EXAMPLES` in `tests/tools/research-append.test.ts`, read from the registry) |
| 7 | `packages/viewer-ui/src/components/sections/<X>Section.tsx` (+ `.module.css`) | `make engine-test` (`field-render-drift.test.ts`) — but only as a **sibling outlier**: if the object renders nothing at all, nothing fires |
| 8 | the `SKILL.md` of whichever skill must populate it | **nothing** |
| 9 | *(required only)* `eval/fixtures/scenarios/*/research.json` + the eval Python stubs | eval suites fail until backfilled |
| 10 | *(required only)* `packages/viewer-ui/src/lib/__fixtures__/` | `make typecheck` |
| 11 | *(a section `research_append` writes)* its `SECTIONS` entry in `src/tools/research-append.ts` (prefix, stamp, `updatableFields`) and its name in `RESEARCH_APPEND_SECTIONS`, the `section` enum | **nothing** — a section left out is simply unwritable; once listed, sites 6 and 12 bind it |
| 12 | *(new section)* its row in `docs/specs/schemas/ownership.json` | `make engine-test` (`ownership-manifest.test.ts`: one row per schema property and `research_append` section, and `merge_tree_persons` among the writer tools of every section the site-14 walker reaches) |
| 13 | *(new array section)* `src/tools/research-query.ts`: `RESEARCH_QUERY_SECTIONS` with a `SECTION_FILTERS` entry, or `RESEARCH_QUERY_EXCLUDED` with its reason; `RESEARCH_QUERY_OPTIONAL_SECTIONS` when the schema does not require it; the section list in the tool's description | `make engine-test` (`research-query.test.ts`: every array section queryable or excluded, the optional set exact; `tsc`: the filter entry); the description, nothing |
| 14 | *(holds tree person ids)* `src/validation/person-id-refs.ts` — `PersonIdRefField`, `PERSON_ID_REF_FIELDS` and a block in `iteratePersonIdRefs`, the one walker behind the validator's dangling-id check and `merge_tree_persons`' re-key; `ResearchRefsUpdated` and its zero object in `src/tools/merge-shared.ts`; the re-pointed list in `merge_tree_persons`' description | **nothing** for the walker: an unwalked id is never re-keyed by a merge or reported once it dangles. Once walked, `make engine-test` requires the `ResearchRefsUpdated` key (`tsc`) and site 12's writer tool |
| 15 | *(new section whose site-12 row claims `hook`)* `packages/engine/plugin/hooks/guard_project_files.py` — the route (`OWNED_SECTIONS`, or the field, claim or append map that fits) and the owner's `AGENT_WRITABLE_SECTIONS` lane; a behavioural block in `tests/packaging/plugin-hooks.test.ts`; its row in the register of `docs/specs/guardrail-enforcement-spec.md` §4. Then `make hook-smoke` | `make engine-test` (`plugin-hooks.test.ts`: the routed sections equal the manifest rows claiming `hook`, every routed agent has a lane, every lane section names the agent on its row); the deny itself, only the behavioural block; the binding, `make hook-smoke`, which no CI job runs; the register row, nothing |
| 16 | *(new array section)* the harness tables: `eval/harness/validators/test_research.py` `_PROJECT_ID_PREFIXES`, `eval/harness/validators/test_universal.py` `DIFFED_SECTIONS`, `eval/harness/harness/replay.py` `SECTION_ID_PREFIX`, and, for a site-12 row claiming `unit`, an `ADDED` entry with its reason in `eval/harness/tests/unit/test_ownership_manifest.py` | `make harness-test` for all four: the three prefix and section tables against site 3's `ID_PREFIXES` (`test_status_question_validator.py` for `_PROJECT_ID_PREFIXES`, `test_section_tables.py` for `DIFFED_SECTIONS` and `SECTION_ID_PREFIX`), and `ADDED` against the manifest's unit-plane writer sets |
| 17 | *(new section)* the tool specs: `docs/specs/research-append-tool-spec.md` (the section union, and a §5 row per precondition), `docs/specs/research-query-tool-spec.md` (the union, the filter row, the optional list); *(holds tree person ids)* `docs/specs/tree-forget-tool-spec.md` §4's walked list and `docs/specs/merge-gedcomx-spec.md`'s `researchRefsUpdated`, re-point and remap lists | **nothing** |

Two things the site list alone won't tell you:

- **Sites 6, 7, and 8 are the "did this field ever become real" set** — 6 teaches
  the model the shape, 8 tells a skill to write it, 7 shows it to the researcher
  in both the Electron viewer and the web workbench. 6 is checked against the
  schema and 7 for sibling-outlier rendering; **nothing checks that 8 exists.**
  A change touching only 1–5 is a schema change, not a feature.
- **Run `make test-all`.** A schema field lands in four different suites —
  `engine-test` (sites 1, 3, 6, 7, 12, 13 and 15, and 14 once the walker yields the
  field), `harness-test` (the JSON-schema mirror, site 4,
  byte-identical across both trees via `test_schema_mirrors.py`, and site 16's
  four tables), `test-js` (the
  TS-interface mirror, site 5) and `typecheck` (site 10) — and no shorter target
  reaches all four. Naming them individually is how the last one gets skipped.

**Add a value to a closed enum** (e.g. `record_basis`, `proof_tier`). The enum
lives in `enums.schema.json` (`$defs`), **not** `research.schema.json` (which
only `$ref`s it). Edit `enums.schema.json` in **both** schema trees,
`CLOSED_ENUMS` in `validator.ts`, and the prose tables.
`tests/packaging/enum-drift.test.ts` checks prose against the schema.

**Do not hand-edit the TypeScript union.** `packages/schema/src/enums.generated.ts`
is emitted from that package's own `schemas/enums.schema.json` by
`packages/schema/scripts/gen-enums.mjs`, chained into `build`, `typecheck` and each app's `dev`
(ADR-0008 tier 2), and gitignored. `src/index.ts` re-exports it. Every closed enum
in `enums.schema.json` is generated, with no exceptions. Regeneration is automatic
and typing a union by hand creates a sixth copy — `gen-enums.mjs` throws rather
than let a hand-written union silently shadow a generated one.

> **Direction ([ADR-0008](adrs/ADR-0008-sync-schema-copies-eliminate-generate-or-lint.md)).**
> These are **four-plus hand-maintained copies of one source**, kept in sync by
> elimination, automatic generation, or lint — never by a step a human has to
> remember. `packages/schema`'s enum unions are generated; everything else is
> linted. **Don't add a fifth copy.** If your change would, say so in the PR.

**Add a field to the tree (simplified GedcomX).** Everything above, **plus** two
engine sites the research.json list has no counterpart for:

- the closed per-object field allow-lists in `src/validation/tree-shape.ts`. The
  validator enforces `additionalProperties: false` from those sets, so an
  unlisted field makes **every writer tool reject the write.**
  `tests/validation/tree-shape-drift.test.ts` diffs those sets against the
  schema, by field NAME only.
- the matching `Simplified*` interface in `src/types/gedcomx.ts`, which the tools
  are typed against, **and** the field's type check in `validator.ts`'s
  `checkTree*` function. `tree-shape.ts` admits the key; only `checkTreeStrings`
  (or its sibling) says what type it must be, so a field added to the allow-list
  and not there is accepted by the runtime validator at the wrong type and
  rejected by the JSON Schema. Nothing catches that, because the drift test
  compares names.

Check whether the change needs a heal rule in `tree-sanitize.ts` for pre-change
trees.

---

## 7. The hosted web workbench

A second product: the same research engine, driven from a browser instead of
Cowork. Local-run recipes are in `DEVELOPMENT.md` ("Running the hosted web
workbench locally"); this section is the shape.

### 7.1 The pieces

| Package | What |
|---|---|
| `packages/schema` | **single source** of `research.json` + simplified-GedcomX TS types and JSON Schemas. Consumed by viewer-ui, web, and server. Mirrors the engine's schemas (§6.4). |
| `packages/viewer-ui` | the extracted renderer — App, the section components in `src/components/sections/`, shared components, `ResearchDataProvider`. **Transport-agnostic** via a `ResearchTransport` interface (`src/transport.ts`). |
| `apps/electron` | the desktop viewer, consuming `viewer-ui` over an **IPC** transport. |
| `apps/mcp-viewer` | the MCP App page: research cards drawn inside Claude. The page ships in the tools image, built by `apps/server/proto/tools/Dockerfile`, and the connector serves it as `ui://genealogy/viewer-<hash>.html`, versioned by the page itself (`docs/specs/project-view-tools-spec.md`). The `.mcpb` and `eb-tools.zip` carry no page. Its tools left the server with the dropped project tools, so nothing on main serves it. |
| `apps/web` | React + Vite client: login, session list, chat sidebar, and the shared viewer over a **WebSocket + REST** transport. With `VITE_SESSION_TRANSPORT=sse` (`make web-proto`) the same client runs over **SSE + REST** against the search-agent prototype's web tier (`apps/server/proto/web`); the `SessionConnection` interface is the seam. |
| `apps/server` | the **FastAPI control plane** (Python/uv): auth + allowlist, session/sandbox orchestration behind a vendor-neutral `SandboxProvider`, and `app/agent/` (the in-sandbox `agent_runner`, mock + real). |

**The `ResearchTransport` seam is the reuse mechanism.** The provider talks only
to that interface — never to `window.api` or a socket directly — which is what
lets the same viewer run in Electron and in the browser. **Build shared workspace
features in `packages/viewer-ui`;** only chat and session-management chrome stays
in `apps/web`.

> **Don't restate the section count as a literal anywhere.** It has been written
> as 11, 13 and 14 in four documents at once. `ls
> packages/viewer-ui/src/components/sections/*.tsx` is the answer, and it cannot
> go stale. `hosted-web-workbench-spec.md` still carries
> 11, but only where it is the historically correct count for the date it
> describes, and it says so at the site.

### 7.2 The sandbox is the per-session server

The decision that shapes this half: production runs on **AWS behind a load
balancer with no session stickiness.** With more than one control-plane instance
and no affinity, `/connect` can land on instance A and the next `/message` on
instance B, spawning a **second agent for the same session** — two agents writing
one project.

The resolution is to put the single per-session pump where there is exactly one
of it: **the sandbox itself.** The browser opens one authenticated WSS **directly
to the E2B sandbox**; the control plane is out of the streaming path entirely.

```
/connect  →  provider.resume(sandbox) + expose_port(8080) + mint_token(sandbox_id)
          →  { wssUrl, token }
browser   →  wss://{port}-{id}.e2b.app/?token=…
sandbox   →  verifies token → spawns agent_runner → streams agent_event + /project deltas
```

The control plane does auth, `/connect`, and file reads (`/state`, `/logs`,
sidecar, feedback) — **never the stream.** `SandboxProvider` (`app/sandbox/`) has
a `LocalProvider` for local dev and an `E2BProvider` for the hosted path
(`make server-e2b`, and the Fly deploy, run `SANDBOX_PROVIDER=e2b`).

An **earlier direction using Ably** as a broker was evaluated and dropped —
E2B's persistence model (`lifecycle: {onTimeout: 'pause'}`, preserving
filesystem, memory, and running processes) made the broker, the presence webhook,
and the idle-suspend reaper unnecessary. `docs/realtime-architecture.md` carries
the full analysis and is the closest thing this repo has to an ADR today.

### 7.3 What is built, and what is not

**Verified on `main` 2026-08-31:** the in-sandbox WS server
(`app/sandbox_server.py`), the E2B image, and the direct-WSS wiring all exist and
match the flow above. There is no idle-suspend loop, and no Ably code anywhere in
`apps/server` — the last comment reference went from `sandbox/e2b.py` on
2026-08-09. Two historical comments survive, neither in a runtime path:
`apps/server/tests/conftest.py` and `deploy/fly.toml`.

**FamilySearch tokens are injected, and encrypted at rest.**
`sessions.sync_fs_token` refreshes the user's grant and writes **an access token
only** (no refresh token) into the sandbox's
`~/.familysearch-mcp/tokens.json` on session create *and again on every
`/connect`*, returning an `ok` / `expired` / `none` state that drives the
client's "Reconnect FamilySearch" banner. Re-injecting on connect is the only
path by which a *fresh* login reaches a sandbox that already exists. The control
plane is the sole refresh owner: concurrent refreshes are serialized with a
per-user `asyncio.Lock`, and a successful refresh pushes the new token to every
live sandbox the user has. The stored `access_token` /
`refresh_token` columns are Fernet-encrypted by `crypto.EncryptedStr` at
SQLAlchemy's Core layer, so no caller can forget to; a decrypt failure soft-fails
to `None`, which `auth.fresh_fs_token` turns into "expired", so a legacy or
wrong-key row self-heals on the next login rather than 500-ing. **The copy inside
the sandbox stays plaintext by design** — the in-sandbox MCP needs it, and both
copies die on the same FS grant clock (8h idle / 24h absolute). That 24h ceiling
is why the at-rest encryption is belt-and-braces rather than a gate on anything:
it costs nothing at runtime, and **it is not a gap and no decision waits on it.**

**Known gaps:**

- **A resumed sandbox may not exist, and nothing checks.** `E2BProvider.resume`
  returns a handle carrying `state=SandboxState.MISSING` rather than raising when
  E2B no longer has the sandbox (`get()` does the same), and `app/sessions.py`
  never reads `SandboxState` at all. The first write into that handle hits
  `_require_handle` and `/connect` 500s. **Check the state yourself after any
  `resume()` or `get()`; the interface will not fail for you.** This is the
  leading candidate cause behind the reported hang where reopening a session
  after inactivity leaves the chat on "Connecting to the agent…"
  (`gh issue list --state open --search "Connecting to the agent"`).

- **E2B Hobby caps *uninterrupted* runtime at 1 hour — not total session
  length.** `_RUNNING_TIMEOUT_S = 3600` is the maximum the tier permits, not a
  backstop we chose: create with 7200 fails 400 "Timeout cannot be greater than 1
  hours" (measured 2026-08-09), while `set_timeout` with a value over 3600 returns
  204 and silently no-ops — so an over-large value fails loudly at create and
  silently everywhere else. But **the window resets on pause/resume**: the
  sandbox is created with `on_timeout: pause` + `auto_resume`, so reaching the cap
  pauses rather than kills, and the next request resumes it (~1s) with a fresh
  hour. A session therefore runs for as many hours as it needs. **Do not read the
  cap as a session-length limit** —
  both "there is a 1-hour cap" and "sessions run for hours" are true at once. The
  control plane sets the outer limit: `/connect` gives a session more than 72 h
  past `projects.created` only a read-only connection (`SESSION_MAX_AGE` in
  `app/sessions.py`), because its sandbox still runs the agent code it was created
  with. The chat replays and the client shows no composer, and the credential
  proxy refuses the session's Claude calls, because reading it resumes its
  sandbox. `/resume` and the read endpoints stay open, so an ended
  session's research can still be read.
  **A turn cannot run through the cap, though.** `set_timeout` cannot push a
  running sandbox's end time past its hour: five minutes after create,
  `set_timeout(3600)` returns success and leaves the end time at start + 3600,
  while `set_timeout(1800)` does move it in (measured 2026-10-15 by
  `apps/server/dev/probe_e2b_heartbeat.py`). So **a turn that runs past one hour
  of continuous sandbox runtime is paused, and the call in flight can fail.** An
  alpha session's feedback bundle (submitted 2026-10-12) froze four times
  mid-turn, each about an hour after a `/connect` or `/resume`; three of the four
  calls in flight failed on resume
  (`image_transcribe` aborted after 15,061 s; `API Error: Failed to parse JSON`,
  twice), and the fourth turn sat until the user came back. That matters because
  a turn is a whole research job — median 53.9 minutes, p90 107.9 — so under
  continuous work one user message reaches the cap mid-flight on about half of
  runs. The heartbeat the 2026-09-21 continuous-work ruling chose, a control-plane
  loop calling `set_timeout` every 300 s, could not prevent this and was removed
  once the probe above measured the cap. Making a turn survive the pause (the Pro
  tier, or pause-aware turns) is not built.

- **The delete-janitor for abandoned sandboxes is unimplemented** — paused
  sandboxes are never reclaimed, by us or by E2B (never reaping them is what
  makes resume work). Nothing suspends a sandbox but the running-timeout above:
  `SandboxProvider.suspend()` has no route and no background task behind it.
  **Compute is only half-gated:** `WsSessionConnection` suspends reconnects while
  the tab is hidden, so a backgrounded tab cannot silently resume a *paused*
  sandbox — but a *running* one keeps billing until its hour elapses, which is
  the larger cost. Iceboxed by lead decision 2026-08-11 as too early, with stated
  thaw triggers: the user pool growing past in-house testers, or someone wanting
  Opus on the model picker
  (`gh issue list --state open --search "delete-janitor"`).

- **Five settings are boot-enforced in production, and one of them can never be
  rotated.** When `PUBLIC_URL` starts with `https` — the sole production
  discriminant — `config.assert_production_config` refuses to boot if
  `session_secret`, `ws_signing_key`, `fs_token_enc_key`, or
  `anthropic_proxy_signing_key` is still at its declared default, or if
  `DATABASE_URL` is unset or blank (which would put a Fly
  deploy on SQLite over an unmounted rootfs). It runs as the first statement of
  `main.py`'s lifespan and names every offender at once, so one deploy fixes all
  of them. **`ws_signing_key` is set-once in practice:** `E2BProvider.create`
  bakes `HMAC(ws_signing_key, sandbox_id)` into the in-sandbox WS server's
  process env and that server is deliberately never restarted across
  pause/resume, so rotating the key orphans every existing sandbox — the control
  plane mints against the new key, the sandbox verifies against the old, and
  every handshake fails with no recovery but a new session
  (`gh issue list --state open --search "WS_TOKEN_SECRET rotation"`).
  **`anthropic_proxy_signing_key` has the same caveat:**
  `HMAC(anthropic_proxy_signing_key, sandbox_id)` is the per-sandbox proxy
  token; rotating the key orphans existing sandboxes the same way.

> **Read the two source docs for reasoning, not for current state — this guide is
> the current-state reference.** `docs/realtime-architecture.md` carries the
> analysis behind sandbox-as-server; `docs/realtime-rearch-status.md` is the
> build log. The status doc's "deferred / known gaps" list is in good shape — the
> Ably dependency, the FamilySearch-token injection, and the wiki-corpus bake are
> all correctly struck through as closed or obsolete. **Its checkpoint section
> above that list is not**, and its three stale lines are corrected in the same
> pass as this one.

### If you're asked to…

**Add a viewer feature.** Build it in `packages/viewer-ui` unless it is chat or
session-management chrome. Reach state through `ResearchTransport`, never a
socket or `window.api` — otherwise it works in one app and silently breaks the
other. Both `apps/electron` and `apps/web` must still typecheck (`make typecheck`).

**Change anything the sandbox runs.** `make server-e2b` does **not** rebuild the
engine — the `genealogy-agent` image bakes its own. After changing
`app/sandbox_server.py` or `app/agent/*`, rebuild the image or the microVM runs
stale code: `E2B_TEMPLATE_NAME=genealogy-agent-dev make sandbox-image` to verify,
since a bare `make sandbox-image` rebuilds PRODUCTION's template in place.
`make deploy` rebuilds the production one as part of the deploy.

**Add a control-plane endpoint.** Pick the router it belongs to — `sessions.py`
(session lifecycle), `auth.py`, `feedback.py` or `anthropic_proxy.py`; `main.py`
mounts those four and nothing else. Run `make server-test`. Keep the control
plane out of the streaming path.

---

## 8. Environments — who loads what

Four environments run the engine, and they load the plugin differently. A fifth,
the search-agent prototype, runs a worker and a tool server, shipped as Beanstalk
bundles by `make eb-bundles` (U12).

**There is one Cowork row, not two.** Every live census has found the same
configuration — the agent runs in a cloud sandbox (`cwd = /home/claude`) and
reaches the host `.mcpb` over the device bridge — on macOS and Windows alike,
with or without a connected folder. What has varied is the **tool-name spelling
the session exposes**, and it varied by *date*: a 2026-08-04/05 session saw the
bare `mcp__Genealogy_Research__*`, the 2026-08-15 and 08-19 censuses saw the
bridged `mcp__remote-devices__Genealogy_Research__*`. The registrar moved. That
is why every agent lists all three spellings (§5.2) — insurance against a moving
target, **not** two environments to build for. A "run mode" that selects a
bridge-free path has never been observed.

| Environment | Skills | Agents | Hooks | Permission mode | MCP server |
|---|---|---|---|---|---|
| **Cowork** | loaded as a plugin | plugin — bare `@plugin:` names resolve | **plugin's** — and the only guardrail here, so a binding failure is unguarded rather than merely un-redundant. **Partly measured**: probed live 2026-07-30 (ADR-0005) for `Write`/`Bash` under a broader matcher; the `research_append` arm (added 2026-08-21) is unmeasured here, and `hook-smoke` drives the hosted loader, not this one | `default` | host `.mcpb` — the exposed spelling has **moved over time**, not by run mode (§5.2) |
| **Hosted control plane** (`app/agent/real_agent.py`) | `plugins=[{"type": "local", …}]` | **staged** into `<project>/.claude/agents/` | plugin's **+ its own `hooks=`** — the plugin half is the one arm of this column that is **measured**, by `make hook-smoke` (§9.1) | `bypassPermissions`, no allowlist | own stdio registration under `genealogy` |
| **Unit harness** (`eval/harness/harness/workspace.py`) | staged into `.claude/skills/` | staged into `.claude/agents/` | **its own `hooks=`** — not the plugin's `hooks.json`, but it **imports the shipped predicates**, so the write lockdown and the ownership rules bind (§5.4) | `bypassPermissions` — chosen over `dontAsk` so declared `Write`/`Edit` still work. No MCP tool is blocked: every registered tool is granted, and `test_tool_allowlist` only warns (§5.1) | mock server under `genealogy` |
| **E2e harness** (`eval/harness/e2e/orchestrator.py`) | staged | staged | **its own `hooks=`** | **`dontAsk`**, which on CLI ≥2.1 denies `Write`/`Edit` outright | live server under `genealogy` |
| **Search-agent prototype** (`apps/server/proto/worker/`, `apps/server/proto/tools/`) | `plugins=[{"type": "local", …}]` from `ENGINE_PLUGIN_DIR` | passed as `agents=`, parsed from the plugin's `agents/` | plugin's **+ its own `hooks=`** (`PreToolUse`, `PostToolUse`, `Stop`) | `bypassPermissions`, `setting_sources=[]` | `build/http.js`, Streamable HTTP at `/mcp` — the one non-stdio row; the worker registers it under `genealogy` with a per-request `Authorization: Bearer`, never `LOCAL`, and a per-request `X-Genealogy-Project-Id` header that binds a `PgS3ProjectStore` on the stack's Postgres/S3 store, plus the `X-Genealogy-Turn-Id` / `X-Genealogy-Claim-Epoch` claim fence (U6) that makes a superseded attempt's writes roll back; a project request is refused 403 unless its bearer's sha256 is the one the attempt stamped on that open turn (U4) |

**The permission-mode column is not a footnote.** It is why the e2e tier and the
unit tier disagree about raw writes for reasons that have nothing to do with the
guardrails: e2e gets a `Write` deny from the *mode*, the unit tier does not, and
the hosted path is restrained by hooks and denies alone. A guardrail proved in
one tier is not thereby proved in another.

**The hosted path does both** plugin-loading and agent-staging, and that is not
redundancy. SDK plugin loading registers agents **only** under the namespaced
name `genealogy-research:<agent>`, while every SKILL.md delegates by the **bare**
name. Without the staging, the `Task` call errors and the model **silently falls
back to a general-purpose stand-in that binds none of the agent's `tools:`**.
Skills are unaffected — the loader registers those under bare names.

Both harnesses load the staged files via `setting_sources=["project"]`.

Other environment differences that bite:

- **Permission mode.** See the column above; `bypassPermissions` on the hosted
  path is why denies and hooks matter more than allow-lists (§5).
- **The unit harness's baseline grants `Write`/`Edit` to every skill**, but its
  own `PreToolUse` hook (`Skill` tracking, the `image_read` context policy, call
  limits) also calls `context_policy.protected_file_denial`, which wraps the
  **shipped** `protected_target` predicate and returns the deny. So the raw-write
  class is gated at call time here too — what differs between the tiers is the
  permission mode, not the lockdown.
- **Tool deferral.** Cowork defers tool schemas above a size threshold, so
  `ToolSearch` is the real load path there (§5.2) for every tool outside
  `ALWAYS_LOAD` (`src/tool-schemas.ts`), whose `_meta` `anthropic/alwaysLoad` opts
  it out of deferral. Whether Cowork honors that key is unverified.
- **The Cowork bridge caps every MCP call at 60s.** A client-side ceiling this
  repo does not set — no `MCP_TOOL_TIMEOUT`/`MCP_TIMEOUT` or equivalent per-tool
  ceiling is defined anywhere in the code — and cannot change from the plugin or
  the `.mcpb`. Any tool timeout
  budget above 60s is therefore aspirational in Cowork: the call is aborted with
  `tool "…" timed out after 60s` before the tool's own budget fires, and its
  eventual result is discarded. The harnesses and the hosted control plane
  register the server over stdio and are **not** capped (committed e2e run
  logs carry `image_transcribe`'s own 180s timeout as a result, so calls ran
  past 60s there). `image_transcribe`'s `OCR_TIMEOUT_MS = 180s` is the first
  budget this bites (though measured 2026-09-08, none of 59 live reads exceeded
  60s — p50 18.7s, max 50.1s; see the spec's Timeout budget section), but
  it is not specific to that tool — `IMAGE_FETCH_TIMEOUT_MS` (90s) and the 60s
  budgets in `wiki-search.ts`/`collections-search.ts` sit at or above the
  ceiling too (`wikipedia.ts` shares one 55s deadline across its requests). **No automated check reaches this** — neither harness
  goes through the bridge — so it is only observable in a live Cowork session.

### If you're asked to…

**Change how the hosted agent session is configured.** Run **`make agent-smoke`**.
Its first arm reads what the hosted runtime actually *resolved* — the SDK init
handshake's agent list (no model call); its second arm runs `run_e2e` against a
dead MCP stub and asserts the abort text (~8s, one billed session start). **No
CI job runs it.** It needs `ANTHROPIC_API_KEY` or an `eval/.env` entry. The target
sets `AGENT_SMOKE=1`, which turns the underlying test's skips into hard errors, so
a missing key fails loudly here while the same test still skips under a plain
`make server-test`. Resolution is not binding: for whether a granted tool actually
*binds*, run `make probe-agent-binding`; for whether the plugin's `PreToolUse`
hook binds, `make hook-smoke`. `agent-smoke` reads the init handshake, which
carries no hook state at all, so it cannot see a hook either way.

**Deploy or rehearse the prototype on Beanstalk.** Use
`apps/server/proto/eb-rehearsal/rehearse.py`. Its README is the runbook, and it implements
the deployment guide in `docs/plan/familysearch-handoff.md` (section 3) for one AWS
account. `plan --dry-run` prints every command and calls nothing. The sites a change
touches:

- **A tier variable.** Pass it through `check_options`. The dev-only names come from
  `scripts/eb_bundles/layout.py`. The environment-value set and the secret-name pattern are
  copies of `apps/server/tests/test_proto_bundles.py`'s, and a test pins them equal. A
  secret goes in `TIER_SECRETS` as an `environmentsecrets` ARN, never as a value.
- **sqsd values.** `up --phase worker` sets both namespaces of
  `apps/server/proto/eb-worker/.ebextensions/01-sqsd.config` at API level, and API-level
  settings override the bundle's. A re-size in that file reaches a running worker only on
  the next `up --phase worker`. `status` reports drift against the work dir's option-settings
  file, not against the template.
- **A probe case.** Add it to the closed `CASES` table. A case that touches `MaxRetries`,
  `VisibilityTimeout` or `RetentionPeriod` sets its `SQSD_*` mirror too, and a test fails
  otherwise.
- **A resource kind.** It needs an entry in `KINDS`, a `down` step and a `prove-empty`
  check. The test's own kind-to-call maps fail until all three exist.
- **A systemd setting on a tier** (the worker's root drop-in). Write it under
  `/usr/lib/systemd/system/web.service.d/`. Every deploy, app or configuration, deregisters
  `web` and deletes `/etc/systemd/system/web.service.d` after predeploy and before the
  restart, and a configuration deploy runs no `.platform/hooks/`. A test pins the path.
- **A `.ebextensions` file.** Name it `*.config`. Beanstalk ignores any other name without an
  error; `scripts/eb_bundles/verify.py` refuses one.
- **Between sessions,** `pause` scales the tiers to 0/0 and stops RDS and the bastion;
  `resume` reverses it. AWS restarts a stopped RDS instance after seven days.

**What nothing checks here.** The tests run against a fake `aws`, so they prove the
commands the tool sends, never that AWS accepts them. The option names in the
`aws:elasticbeanstalk:sqsd`, `aws:elbv2:*` and `environmentsecrets` namespaces come from AWS
documentation: `describe-configuration-options` lists them only for an existing
environment's tier. Only a live run checks them: the first (fts-int, 2026-10-07) found four
faults the fake could not (RDS capacity, a zone without the instance type, drift as
Beanstalk reports options back, a rejected update read as success), and no CI job runs one.
Beanstalk itself reports a deploy successful while the app exits at once, so environment
health is the only signal that a tier refused to start.
The account-id leak check (`rehearse.py leak-check`) runs only where `.local/` exists, so
CI skips it. In CI, that rule is enforced only by the 12-digit account-id scan in
`apps/server/tests/test_proto_rehearsal.py`, over the paths in its `SCAN_PATHS`; each of those
outside `apps/server/` needs a line in `server-tests.yml`'s `PATTERNS`, which a test pins.

---

## 9. Verification — how you know you didn't break it

### 9.1 What to run

| Command | Covers | **Does not cover** |
|---|---|---|
| **`make test-all`** (= `scripts/test.sh`) | **everything offline**: typecheck, JS workspace, `apps/server`, engine + packaging lints, CRUD UI, eval harness. The target delegates to the script, so the two are one command; the PR template names it. Runs every suite before reporting, so one failure doesn't hide the next. Deterministic and free — **no suite in it calls a model**, which is what keeps it ~30s and therefore actually run. | anything needing a model or a live API: a single tool (`dev/try-<tool>.ts`), agent tool binding (`make agent-smoke`), skill behaviour (`make eval-skill`) |
| `make test` | `test-js` + `server-test` | **engine, packaging lints, harness** — an engine-only change gets *zero* coverage, and this is **not** the eval-harness gate despite what `CLAUDE.md` and `DEVELOPMENT.md` imply |
| `make test-js` | the JS workspace (turbo): web, electron, mcp-viewer, viewer-ui, schema, eval/app — including the **`packages/schema` TypeScript mirror** (`schema-interface-drift.test.ts`) | Python; the engine (npm-managed, outside the pnpm workspace); eval/app's Playwright suite (needs a browser — its own CI job) |
| `make engine-test` | `packages/engine/mcp-server` (vitest) + all packaging lints | the `packages/schema` mirror; anything needing a live API |
| `make engine-test-pg` | the same suite with every tool's project I/O on `PgS3ProjectStore` (`PROTO_STORE=pg`, the compose Postgres + MinIO; CI's `vitest-pg` job), failing on any skipped test, then the harness's live `--store pg` cases (`test_pg_store_switch.py`), then `proto-store-test`'s keyless arm. The tests still seed and assert on disk: `tests/helpers/pg-routing-store.ts` mirrors each project directory into its own Postgres project around every call | the cases marked `fileStoreOnly(...)` (symlinks, nesting, permissions, the rename seam, a document that is not JSON), which run on the file store in this leg too; per-request binding and the claim fence (`http-server-pg.test.ts` and the store suite own those); any skill or agent on Postgres (the paid half of U15) |
| `make harness-test` | `eval/harness` (pytest) — including the **`packages/schema/schemas/` JSON mirror** (`test_schema_mirrors.py`) and the three write-lockdown copies' parity | engine unit tests, though it *does* execute the compiled `build/` — a broken engine fails here wearing the costume of a harness bug. **Not** the TS half of the `packages/schema` mirror — that is `make test-js` |
| `make typecheck` | the whole JS workspace (turbo) | Python; and it is not the only viewer gate — `make test-js` runs viewer-ui's vitest suite (including `schema-interface-drift.test.ts`), and `make engine-test` runs `field-render-drift.test.ts` against the viewer's section components |
| `make server-test` | `apps/server` (FastAPI, pytest) | the in-sandbox path on real E2B |
| **`make agent-smoke`** | that the hosted path resolves plugin agents under bare names (arm 1 — keyless, and now run in CI by `server-tests.yml` under `AGENT_SMOKE=1`, which fails a missing prerequisite loudly rather than skipping), and that a dead MCP server triggers the init-message abort with captured stderr and no files written (arm 2 — bills a session start, stays hand-run) | whether a granted tool actually **binds** — that is `make probe-agent-binding`; **anything hook-shaped** — it reads the init handshake, which carries no hook state at all, so a `hooks.json` that stopped loading passes it silently (that is `make hook-smoke`); the ToolSearch backstop and `run_e2e_test` fallback abort paths |
| **`make hook-smoke`** | that the **hosted SDK loader actually binds** the plugin's `PreToolUse` hook: reads `hooks/hooks.json`, matches a real `research_append`, shells `guard_project_files.py` and blocks — attributed by requiring the guard's own reason text, with the SDK-side hook cleared and a hooks-removed control arm. Hard-errors without a key | **Cowork's loader**, which is a different one and reachable only by a human in a live session; the guard script's *decisions* (that is `plugin-hooks.test.ts` and the parity test). The Cowork half stays on the `nothing-checks` register either way; a person saw the raw-read deny bind there on 2026-11-05 (one session, Windows), which nothing re-runs |
| **`make probe-agent-nesting`** | that the **hosted SDK loader** lets a plugin agent spawn another at depth 2, and which `tools:` spelling binds the spawn tool (`Task` and `Agent` both do; the call is named `Agent`) — read off the driver's own `tool_use`, with a no-grant control arm, plus a driver spawning three real `record-extractor`s in parallel, verified by what lands in `research.json`. Hard-errors without a key; ~$5 | **Cowork**, depth 3, and anything the nested agent did — the SDK streams no depth-2 messages |
| `make replay-sizes` | the **size** of the local-state read tools' answers (`research_query`, `project_context`, `person_warnings`, `merge_warnings`, `validate_research_schema`) — a base build vs the working build, re-asked every call the committed e2e runs recorded, over `research.json` rebuilt as of each call. Free, no model, no network, ~25 s; exact (an unchanged build reads Δ = 0) | the network tools — FamilySearch and wiki, ~57% of answer chars (T1.4c); writers; the tree's state mid-run (the final tree stands in); how many later turns re-read an answer, so no dollars; turn count; prose; anything about research quality |
| `make replay-collapse` | rule `plan-log`: that one `research_query {log, questionId}` call returns **exactly** the entries a recorded `log × planItemId` walk read; rule `plural-id` (`RULE=plural-id`): that one call carrying a **list** of `personId`/`assertionId`/`sourceId`/`recordId` returns exactly the union of the recorded one-id walk's answers (the base build's own singular pages), with `count` and `countById` right on every page and no page past the 50,000-char spill. Both report how many calls that removes (N → M) — free, no model, ~15 s; refuses to pass on an empty or wrong notebook (each replayed walk count must match the recorded one; plural-id classifies a miss as `source-id-unstamped`, allowed, or `ledger-missing-writes`, allowed only for its pinned groups, and anything else is exit 3) | **whether agents adopt the filter** — that is model behaviour, measured on a unit or e2e run; runs whose capture was stripped (their walks report `unverifiable`); **turns**, except on runs whose timeline carries message ids; the `contains`-mode sections (`conflicts`, `hypotheses`, `timelines`, `proof_summaries`) — no recorded walk uses them, so only vitest covers their list path |
| `make eval-skill SKILL=<name>` | one skill's unit suite against mocked MCP fixtures | multi-turn decay — it grades a single invocation in fresh context |
| `make eval-skill SKILL=<name> STORE=pg` + `make unit-pg-parity` | the same suite with every live tool call on `PgS3ProjectStore` (U15; non-releasable, logged to `eval/runlogs/unit-pg/`), and its parity with the newest file-store log: outcome flips and any live response that reads as a store fault | a fixture-backed tool's I/O (only live tools touch the store); the hosted worker's per-request binding and claim fence; anything after 2026-10-12 — no job re-runs it, so it is a dated measurement, not a check |
| `make judge-report` | the **unit judge itself**: which rubric dimensions never vary across a suite (a flat dimension grades nothing, whatever it nominally measures), plus the judge-vs-human agreement recorded in the `.ann.json` corrections. Reads committed run logs only — **no model call, no cost**. Pairs with `/audit-rubric`, which asks the same questions one skill at a time by LLM judgment | whether a flat dimension is *wrong* — it reports the flatness, not the fix. Reads one run log per skill (the newest), so it cannot see variance across versions. It reports no flakiness either: per-test pass rates are `make eval-health`'s job. Read a silent flakiness column as this instrument being blind to it — never as evidence that the suite is stable, and never as licence to leave a flapping test alone |
| `make e2e-run TEST=<fixture>` | one fixture against **live FamilySearch**. Order of magnitude: single-digit dollars and about an hour, with a long tail either way | everything outside that fixture. A capped or timed-out run is the expensive tail, not an exception — and runs that abort before a `ResultMessage` record **no cost at all**, so any total is a floor. **Re-derive rather than quote:** `make e2e-latency` reads per-fixture cost and wall-clock off the committed logs. Nothing recomputes a corpus-wide median — `make e2e-corpus`'s spend line reports recorded / estimated / unrecoverable **totals**, not a per-run central tendency — so a figure written into prose here is a hand-maintained copy, which is why this cell no longer carries one. |
| `make matcher-accuracy` | the **matcher's ranking** over the record-hint fixtures whose `fixture.json` `hint.identity` is `same` or `different`, each pair scored through `matchPairs` (`packages/engine/mcp-server/src/utils/matcher.ts`, the call `same_person` and ranking make, so it measures whichever matcher config.json names): the AUC, the confusion table at the person-evidence bands (score > 0.7 and > 0.4), and the pairs those bands misrank. Needs a FamilySearch login (`make e2e-login`), so no CI job runs it. Exits non-zero when the AUC falls below `MIN_AUC` (default 0.65), and when nothing was scored, a class is empty or a labelled fixture could not be scored (e2e spec §3.6.2) | `unresolved`, `null` and draft hints — listed as skipped, never scored; the inputs `rank_search_matches` hands the matcher (a staged search hit, not a `record_read` of the hinted persona); FamilySearch's own hint ranking; whether an agent acts on the score. A floor, not a pinned value: a matcher change that lowers the AUC but stays above `MIN_AUC` passes |
| `make e2e-single-ask [TEST=<slug>]` | one **ordinary turn** per fixture (`eval/tests/e2e-single-ask/`) against live FamilySearch: which unit the main thread ran first (or that none did), that no research job started, that the expected source or log entry was saved (or, for an "answer already attached" ask, that none was), that named tools were or were not called, and, where a fixture asks, that the turn ended on a "Continue with …?" offer — deterministic, no judge. A fixture with no starting files starts in an empty folder, as most first messages do, and every turn gets Cowork's routing sentence. Live and billed | the hosted alpha's own system prompt, which differs from the harness's; Cowork's plugin-namespaced loader; anything past the first turn. Spec §16 |
| `make e2e-lite-run TEST=<slug>` | one fixture as an **MCP-lite run**: Opus 5.5 holding only the genealogy server, no plugin, no project, one turn, graded from its final reply by the reply judge, with the answer-hiding tools refused, the person tools answering from the fixture's starting tree through a settings folder of the run's own, and the run written to the lite run-log folder. `DRY_RUN=1` prints what it would send. Live and billed, and refused while the server is still the old stack | the old stack and its tree; whether the reply judge's labels are right, which only grading the runs checks; per-call timing. Spec §17 |
| `make e2e-lite-grade RUN=<run-<ts>.json>` | an **old-stack run graded from its final reply** by the same reply judge, written to the lite run-log folder so it compares with a lite run on the same footing. One judge call | the old run's tree grade and files, which it never touches; a log before harness schema 8, or one whose calls carry no thread tag, whose reply cannot be told from a subagent's; a run ending on the CLI's API-error text, which is not a reply. Spec §17 |

### 9.2 The lint layer

Drift is CI-enforced, not conventional. In `packages/engine/mcp-server/tests/packaging/`:

| Test | Asserts |
|---|---|
| `manifest.test.ts` | `manifest.json`'s `tools` ↔ `allToolSchemas`, **and** that every registered tool has a dispatch case in `src/server.ts` (none missing, none orphaned, none duplicated) |
| `agent-tool-names.test.ts` | all three spellings; derives both `display_name` prefixes from the manifest; all five registration sites agree on `genealogy`; no `select:mcp__…` in any plugin body |
| `plugin-hooks.test.ts` | `INCLUDE` carries `"hooks"`; runs the real guard script |
| `skill-description-length.test.ts` | the 1024-char cap |
| `skill-guidance.test.ts` | 4 `places-guidance.md` copies byte-identical to the canonical, the 5th (`init-project`) pinned to its own sha256, and every skill in exactly one of the two lists |
| `skill-reference-reachability.test.ts` | both directions between a skill's `references/` folder and its `SKILL.md`: every file present is named by the body or by a reference the body names (one transitive hop), and every file the body names is present. Carries each pending case as a **shrink-only** exemption list with a measured reason, and fails when an entry becomes stale — deleted, wired up, or created — so neither list can outlive the problem |
| `enum-drift.test.ts` | prose enum tables ↔ `enums.schema.json` |
| `catalog.test.ts` | every registered tool, shipped skill, and plugin agent is named in `docs/catalog.md`, and any stated tool or skill count matches the code |
| `tool-schema-enums.test.ts` | no MCP tool input schema re-types a closed enum's values, exactly **or stale**; two documented `sex` exemptions |
| `research-append-examples.test.ts` | the worked `research_append` payloads ↔ their `research.schema.json` `$def` — field names, enum values, and one example per writable section |
| `field-render-drift.test.ts` | a `research.json` field is not an unexplained outlier among its own siblings in the viewer — if its object is displayed, each field renders or carries a reason it should not |
| `gps-mentor-craft-doctrine.test.ts` | the four clauses of `gps-mentor`'s craft mode whose silent deletion would be invisible until a user hit it — the required scope sentence, the refusal row, advisory severity, and the `craft: true` marker (`gps-mentor-agent-spec.md` §6.4) |
| `gps-terminology.test.ts` | no plugin prose collapses the two evidence axes into "primary/secondary source" or "primary/secondary evidence", with an allow-list keyed to (file, line) for the `citation` agent, which must quote the wrong phrasing back to correct it |
| `adr-links.test.ts` | ADR required fields; every repo path cited in an ADR's **live** `Applies to` / `Enforcement` still resolves. `doc-links.test.ts` now also checks every section of every ADR, so this path check is a subset of that one |
| `doc-links.test.ts` | every repo path, markdown link, `make` target and **slash command** cited by `docs/task-lifecycle.md`, `CLAUDE.md`, `docs/skill-to-agent-pair-conversion.md` and by **`.claude/{agents,commands,skills}`** still resolves; the same minus slash commands for every `.md` under **`docs/`** except `docs/plan/` and `docs/deep-dives/`. A path absent on purpose — retired, gitignored, cited in a dated record as it stood then, or named as a file still to create — is a named `KNOWN_ABSENT` entry with its reason. Also bans `:NNN` line cites to `.ts`/`.py`/`.mjs`/`.md` files anywhere under `docs/` except `docs/plan/` and `docs/deep-dives/`. Shares its extraction rules with `adr-links.test.ts` via `repo-paths.ts` |
| `prompt-budget.test.ts` | warn-only: prints the byte-size change a PR makes to every `SKILL.md`, agent body and `CLAUDE.md`, reading the base side from `origin/<base>` with `git ls-tree`. No ceiling, no threshold, nothing committed. Tool descriptions are not covered |

Plus, from `.github/workflows/check-runlogs.yml`:
`check_skill_frontmatter.py` (for **skills and agents**: description length and
angle brackets on the folded value, plus `name` — kebab-case, ≤64 chars, matching
the directory or file stem — also run by the packaging script),
`check_runlogs.py` (the blocking run-log/annotation gate on any skill change,
§3 — plus a **warn-only** arm that maps a changed shared fixture
(`eval/fixtures/{scenarios,mcp}/<name>`) to the skills whose tests reference it
and warns when their run logs go stale), and four **warn-only** lints
worth knowing because they fire right after the most common tasks:
`check_tool_coverage.py` (a skill declares a tool with no fixture in its corpus —
what happens after you add a tool), `check_rubric_tool_drift.py` (a tool named
in a rubric, `judge_context`, or an **agent body** that isn't in its declared
tools — what happens after you grant one), `check_negative_reciprocity.py`
(a negative routing edge `A → B` with no `B → A` test backing it — what happens
after you widen a description), and `check_slot_queue.py` (an open issue's
`**Touches:**` line names a path in the eval snapshot this PR is about to make
stale — what happens right before you buy a paid run).

**These live outside `tests/packaging/`, and the inventory above will not
lead you to them:**

- `packages/engine/mcp-server/tests/validation/tree-shape-drift.test.ts` —
  diffs `tree-shape.ts`'s closed per-object field allow-lists against
  `tree-gedcomx.schema.json`. Runs under `make engine-test`.
- `eval/harness/tests/unit/test_schema_mirrors.py` — the two schema trees stay
  byte-identical. `eval/harness/tests/unit/test_write_lockdown_parity.py` — the
  three write-lockdown copies agree. Both run under `make harness-test`.
- `eval/harness/tests/unit/test_unit_test_corpus.py` — every committed file
  under `eval/tests/unit/` validates against `unit-test.schema.json`, by calling
  `loader.load_test` rather than re-implementing it. Catches a schema violation
  and unparseable JSON alike; both were previously invisible until the next paid
  eval run. Runs under `make harness-test`.
- `eval/harness/scripts/check_e2e_fixtures.py` — **blocking**, from its own
  workflow (`.github/workflows/check-e2e-fixtures.yml`), on any change under
  `eval/tests/e2e/` or `eval/runlogs/e2e/`. It is not part of `make test-all`,
  so a fixture change can pass locally and fail in CI.
- `packages/engine/mcp-server/tests/utils/staged-compaction.test.ts` — that the
  search tools' post-staging reductions (§6.1) are **idempotent**. The tool
  suites already cover what each reduction does; this covers the property the
  eval harness depends on, and only it can. `mock_mcp.py` applies these to canned
  fixtures. Every fixture is in the full shape today, so nothing applies them
  twice yet; this pins idempotency ahead of the first fixture re-recorded from a
  live call, which would arrive already reduced and be damaged by a destructive
  second pass with no tool test seeing it. Runs under `make engine-test`.

### 9.3 The two eval tiers

- **Unit** (`eval/tests/unit/<skill>/`) — mocked MCP fixtures, a per-skill
  `rubric.md`, a deterministic validator per skill, an LLM judge, snapshot-hashed
  run logs, and negative routing tests across 25 skill suites. **446** committed
  test definitions (`make eval-inventory`) — one JSON file per test under
  `eval/tests/unit/` — and across the 25 live suites the latest run log per suite
  totals **446 rows, 389 passing (87%)**. Those two numbers count different things
  and can diverge in either direction: a test defined after its suite's last run
  has no row, and a row survives for a test since deleted. Both numbers are facts
  about the snapshots — not an identity, so re-derive rather than quoting them.
- **E2e** (`eval/tests/e2e/<fixture>/`) — live FamilySearch, 106 fixtures
  (`make eval-inventory`; directories carrying a `fixture.json`; `eval/tests/e2e/` holds one more
  directory that is not one), blind
  human `.ann.json` annotations, and `calibrate_judge` measuring judge-vs-human
  agreement **offline** rather than inferring it from expensive live runs. Three
  axes: `verdict` (genealogical), `compliance` (guardrail), and
  `outcome` (the gate, which carries the genealogical verdict) — so a run whose
  answer is right but whose audit trail was not earned **passes the gate with the
  bypass recorded on the compliance axis**. It failed until 2026-09-25, when the
  §8 detectors were demoted for not discriminating; the accepted costs are in
  `docs/specs/guardrail-enforcement-spec.md` §8. The tier is sampled on a **fixed four-fixture panel**,
  filed one issue per run by `/file-e2e-panel` (on demand, not on a cadence) and
  read by `make e2e-panel`: the fixtures are held constant because fixture difficulty
  varies enough that a changing mix, not a changing system, would explain most of
  any month-to-month move.

### 9.4 What nothing checks

**Read this before you trust a green CI run.**

Much of this system has no automated guard, and several of those gaps fail
*silently* in production while CI stays green.

**The enumeration is the board's job, not this file's.** A table of them lived
here and could not be kept honest: a `Tracking` column was deleted 2026-08-05
because it was edited every time an issue closed, and the rows themselves went
the same way — one described a lint as existence-only for weeks after it was
hash-pinned. The register is the `nothing-checks` label — every gap this table
held carries it, and an issue leaves the register by closing rather than by
someone remembering to delete a row:

```sh
gh issue list --state open --label nothing-checks                       # the whole register
gh issue list --state open --label nothing-checks --search "<mechanism>"  # just yours
```

**A new gap is a labelled issue, not a row here.** File it
(`CLAUDE.md` § "Work you find along the way") with `--label nothing-checks`.
Do not search for the phrase instead of the label: issue titles name the
mechanism, not the shape, so a text search finds about half of them and returns
confident near-misses for the rest.

Four of these gaps are **architecture rather than backlog**, because each one
changes how a correct change is made:

1. **Spelling is not binding.** No *CI job* proves a declared agent tool actually
   *binds* at runtime — every lint stops at the name, and the SDK handshake
   exposes only name/description/model. `make agent-smoke` reads what the runtime
   *resolved*, not what bound. So a green CI run says nothing about whether an
   agent can call what you granted it (§5.2, §8). What closed part of this:
   `make probe-agent-binding` spawns a probe agent and reads whether a real tool
   call landed, off the `tool_result` rather than the agent's prose. It is a
   live, billed probe rather than a check — run it when the CLI or the SDK moves.
   And it answers the question only for the **hosted** options it builds; Cowork
   still has no instrument but a live session, and only for the spelling that
   session exposes. `make probe-agent-nesting` does the same for the spawn tool
   (`Task` vs `Agent`), with the same hosted-only limit.

   **The same shape holds for the `PreToolUse` hook, and it is worse there.** No
   CI job proves the plugin's hook binds either — and unlike a toolless agent,
   which the runtime refuses out loud, a hook that stops binding is *silent by
   construction*: `guard_project_files.py`'s contract is "never raise, fall
   through to allowing the call", so a hook with no binding is indistinguishable
   from a hook with no opinion. `make hook-smoke` is the analogue of
   `probe-agent-binding` here — it drives the real `build_options`, provokes a
   `research_append` on `proof_summaries` (the arm with no redundant copy in the
   hosted path) and requires the guard's own deny text, with a hooks-removed
   control arm so the deny is attributable. Hosted-only, for the same reason.
2. **Nothing checks the sandbox image itself.** `make deploy` now builds and
   pushes the `genealogy-agent` E2B image, and `/api/health` reports the commit
   baked into it, so a deploy no longer silently leaves production on weeks-old
   skills, agents and MCP tools. What remains unchecked is the image as an
   artifact: no CI job builds or verifies the template, `make server-e2b` runs
   whatever is baked into the one it resolves, and a bare `make sandbox-image`
   rebuilds PRODUCTION's template in place from the working tree. Build a dev
   template (`E2B_TEMPLATE_NAME=genealogy-agent-dev`) when verifying (§7).
3. **Every measurement in this repo describes the eval corpus, not production.**
   There is no production telemetry: `apps/server/app/obs.py` is PII-free stdout
   logging, and `sandbox_server.py`'s buffer is a reconnect *replay*, not a tool
   ledger. Every compliance rate, cost figure, and guardrail measurement here is
   computed over `eval/runlogs/`, so none of them answers "is this getting better
   for a real user?" **Do not quote a violation rate** and do not graduate a gate
   on one. The detectors are uncalibrated, and one of their two blind spots is now
   measured as **unclosable rather than merely unclosed**: nothing available to the
   harness observes skill *completion*, so the caller-attributed recency check is
   shadow-only permanently, not pending calibration — do not plan a calibration
   pass for it (`make e2e-skill-episodes`; `guardrail-enforcement-spec.md`, "What
   the success gate can and cannot see"). `make e2e-corpus` deliberately reports
   counts, refusing a percentage whose denominator would be doing the work. Read
   its `concentration:` block before quoting even a count.
  4. **The connector and Cowork step hook's binding: live sessions only.** Under
     `docs/specs/research-step-mode-spec.md` decision 25 (lead, 2026-10-19, widened
     2026-11-19 and 2026-11-24) every plane enforces the step boundary in code. The FS
     prototype and the hosted alpha load `step_boundary.py` in process and deny, then
     halt; the connector and Cowork get the plugin hook `step_gate_hook.py`, which
     denies and never halts. The in-process gates are tested (`make server-test`) and
     the e2e and unit harnesses apply the same library. The plugin hook is not: its
     packaging tests (`step-gate-hook.test.ts`) prove what it *decides*, and nothing
     in CI proves a runtime *binds* it. `make hook-smoke` drives the hosted loader,
     where the hook is silent under `GENEALOGY_HOSTED_PLANE`, so it cannot show the
     hook binding either. Since the hook must never raise, one that stopped binding
     looks exactly like one that allowed every spawn. **Do not read a passing step-mode
     test as evidence the boundary holds on the connector or in Cowork.** The only
     instrument is a live connector chat or Cowork task on a branch's uploaded plugin,
     for the same reason as gap 1; none had been run as of 2026-11-24.

### 9.5 An autonomous run must be able to reach what a production run can

**Nothing here measures production — every figure in this repo is computed over the
eval corpus (§9.4). The e2e tier is the closest proxy: live FamilySearch, the whole
route end to end. It holds only so far as the run it measures can do what a user's
run can do.** Every capability an autonomous run cannot reach is a capability the
benchmark never exercises and never scores — so the gap is invisible in exactly the
place you would look for it. A divergence here does not make the number noisy; it
makes the number about the harness.

This generalizes a rule `CLAUDE.md` already states narrowly for one dimension —
"the eval harness emulates production's permission model," grant what production
grants. Permissions were the first instance, not the whole rule. `CLAUDE.md` owns
that statement and wins on conflict; this section is the general case and the
reason it exists.

**The test that separates a correct mode difference from a bug: does the rule
remove a *pause*, or a *capability*?**

Removing the pause is correct and is the established shape. `agents/proof-conclusion.md`
states it for one gate — route to the missing skill instead of asking, because who
decides changes nothing about whether the gate runs. **Generalized: it changes who
decides, not what the run can reach.** `question-selection` applies the same shape —
with nobody waiting to answer, skip the ask and take the action.

Since 2026-09-23 no agent reads `--autonomous`: the question an agent asks is only ever
"can a human act on this right now?". Two bodies keep a genuine two-sided answer because
a human sometimes CAN, and each reads it from the `userPresent` field of its delegation:
`search-external-sites` (a user who named the plan item will capture it; mid-run
nobody will) and `agents/question-selection.md` (a user can pick which fact of the
objective first; mid-run nobody can). `search-hints` decides hints itself on every run. Each has eval fixtures on
each side. The mode difference survives in the router, which sets that field from the
flag: on an autonomous e2e run the router hands search-external-sites `userPresent: no`
where an attended run leaves it at `yes`. So an autonomous e2e run is meant
never to reach its `yes` side, and `ut_research_ue1` (tag `delegates-user-present-no-external`)
checks that the router sends the field on the opening turn of an autonomous run.
That is narrower than the miss it was written for: one committed step-mode run
spawned search-external-sites without the field 166 tool calls in, and its capture
item stayed waiting (`docs/specs/e2e-test-spec.md` §5). No check covers a spawn
later in a run, or an attended run's `yes`.

Removing a capability is the bug. Two were found on 2026-08-31, both in skill bodies,
both green in CI for months. The first is fixed; the second stands:

- **The plan freeze — fixed 2026-09-01.** `search-records` told an autonomous run it
  had no ad-hoc searches, which closed the skill's self-initiated route back to
  `research-plan`, and `research-plan` compounded it by superseding a plan "only when
  the user is explicitly re-planning" — never true with no user — so even reaching the
  skill changed nothing. Both sentences are gone: the routed row and the supersede
  condition now read the same in either mode. Measured consequence while it stood:
  across the committed e2e corpus, 93% of question-plan pairs carried exactly one
  plan, and only seven plans in the whole corpus were ever superseded. The fix carries
  a second half — the orchestrator's dispatch row is now scoped to the **active** plan,
  because a revision leaves unexecuted items behind on the plan it retired.
- **External-site captures.** `search-external-sites` marks a plan item `skipped`
  when no user is present to click a paywalled link. Controlling for
  fallback items, that produces a 76% skip rate on primary Ancestry items against
  12% on FamilySearch — so corpus breadth on external repositories cannot be read as
  production breadth.

**When the divergence is genuinely forced, supply the input rather than removing the
capability.** The second case above is not irreducible: `provided-documents/` in a
fixture is copied into the workspace root where an uploaded capture would land, and
named in the user message so the agent reads it instead of asking. The mechanism is
built, spec'd and unit-tested; it is used by three of the fixtures. A headless run
cannot click a link, but the fixture can hand it what clicking would have produced.

**If you truly cannot supply it, label the outcome honestly.** The failure mode is
reusing a status that already means something else: `skipped` is defined as "the
search was determined to be unnecessary," while a deferred capture means "could not
be attempted." Those are opposite claims to the exhaustiveness gate, whose own
doctrine separates a pursued-and-unavailable source from an unsearched one. A
forced divergence that is recorded as a judgement call is worse than one recorded
as a limitation, because only the second can be measured later.

**What nothing checks.** No test compares the capability set an autonomous run can
reach against an interactive one's, and no fixture check asserts that a plan reaching
an external repository ships the capture that repository requires. Both instances
above were added to a skill body, in prose, with every suite green. Per §9.4, that
absence belongs on the board under `nothing-checks` rather than in a table here.

### If you're asked to…

**Verify a change.** Match the instrument to the layer: a tool → `make engine-test`
plus `dev/try-<tool>.ts` against the live API; a schema field → `make engine-test`,
`make harness-test`, **and** `make typecheck`; a skill body → `make eval-skill`
plus the annotation gate (§3); routing or anything cross-skill → a live
`make e2e-run`, named in the PR; hosted agent config → `make agent-smoke`. Then
run `make test-all`, which the PR template requires. **If you cannot name the
check that would have caught your change, say so in the PR** rather than implying
CI covered you (§9.4).

**Write a rule that behaves differently when no user is present.** Ask which of the two
things it removes: a pause, or a capability (§9.5). Note that no agent reads
`--autonomous`: key an agent's rule on the `userPresent` field of its delegation, not on a
string in the message. The router sets that field per agent: in its spawn-fields paragraph
(§"What to do"), in §"One step per turn", in §"Wrap it up" and, for search-external-sites
and question-selection, at the routing rows that reach them; a new agent that needs it also needs its own line in the router.
Removing the pause is the established shape and is fine: decide instead of asking, and
log the decision.
Removing a capability makes the benchmark stop measuring production, silently, and
is almost never what you want. If a headless run genuinely cannot perform the step,
supply its input as a fixture rather than deleting the step, and if you cannot do
even that, record the outcome as a limitation rather than reusing a status that
means a judgement was made.

**Debug a failing e2e run.** Check the two setup gates first — `make e2e-preflight`
and `make e2e-login` (the FS token lasts ~24h, and its absence looks exactly like
an agent failure). Then `make e2e-view TEST=<slug>` loads the run into the viewer,
`make e2e-corpus` gives the three axes plus violation counts, the per-arm split
and per-fixture concentration, across the last 14 days of committed runs —
most run-log readers window that way, `SINCE=all` to opt out — `make
e2e-agent-tools` reports, per plugin agent, which declared tools it never
actually called across those runs, `make e2e-rule-adherence` reports, per
registered rule, how many episodes obeyed the instruction over those runs
(counts, not rates), `make e2e-writer-attribution` reports which
subagent wrote a project document and whether an ownership row says it may
(the one reader that defaults to the whole corpus, because a manifest gap is not
a freshness question), and the
`/interpret-e2e-result` skill exists to read the log for you. `make
e2e-ranked-reads` reports whether the main thread's `record_read` calls landed
inside the ranker's **visible** top 3 — visible is the limit, because
`judge.py` truncates `ranked.matches` past three entries, so it cannot tell a
read at rank 7 from a read of an unranked record. It says nothing about
subagent reads, which never saw the `ranked` block and are counted separately,
and it prints counts rather than a rate for the reason §9.4 gap 3 gives.
Mechanics:
`docs/e2e-testing-guide.md`. Before concluding the agent regressed, rule out the
four other causes: an eval defect, FamilySearch data drift, single-run jitter, and
a sub-skill regression rather than a routing one.

**Add or change a unit eval test.** `docs/specs/unit-test-spec.md` is the
format; `eval/README.md` is the workflow; `eval/tests/unit/<skill>/` is where it
lives. A test is not just its definition: it usually needs a matching
`eval/fixtures/mcp/` response, a dimension in that skill's `rubric.md`, and a
check in `eval/harness/validators/`. A fixture's `response` must be a shape its
tool can actually return, checked per tool against the handler's declared return
type; copy the envelope from a sibling fixture for the same tool rather than
writing a short form, because a nil result still carries every field a hit
carries. `test.id` must be unique across the **whole**
corpus — a duplicate is a blocking CI failure — and `runs_per_test` is pinned to
1 by policy. **The pin buys suite wall-clock, not permission to ship a test that
flaps.** A test that does not pass every run is a defect — in the test, its
fixture, its rubric, or the skill — and it gets diagnosed and fixed
(`docs/skill-lifecycle.md` carries the symptom-to-fix table). A suite run's
fail-retries only keep one flake from blocking an unrelated PR; `make
eval-health` lists the tests below the 95% bar whose newest first run is also
non-pass (the others appear under PASSED ON THE NEWEST LOG), and a suspect test re-runs with
`run_tests.py --test <id> --runs-per-test 3 --runlogs-root <tmp>`.
97 of the 446 definitions are **negative** tests that exist to prove
a skill does *not* trigger; add one whenever you widen a description — and add
its **reciprocal** in the other skill's directory, since a negative test pins one
direction of a routing pair only and the fix that stops A over-triggering is
exactly what can start B under-triggering (`unit-test-spec.md` § 6;
`check_negative_reciprocity.py` warns on the one-directional ones).

**Write or update a spec.** `docs/specs/<tool>-tool-spec.md`, landed **before**
the tool. A spec is checkable when it states, per behavior: the exact input
shape, the exact output shape, and the error case *with its message text* — a reviewer has to be able to
quote both sides, so anything written as narrative rather than as a contract
cannot be cited against the code. Copy the shape of a recent one
(`docs/specs/project-context-tool-spec.md` is a good model).

---

## 10. Open questions

**Unsettled questions are tracked as issues, not enumerated here** — the same
reason §9.4 no longer carries a table. A question settles without telling this
file, and a list that lags is worse than no list, because it invites re-arguing
something already decided. The live register is the board:

```sh
gh issue list --state open --label needs-decision   # blocked on one answer from the lead
gh issue list --state open --label high-priority    # take these first in your lane (soft ordering; /fill-ready owns it)
```

That label — not `senior`, which is work that stays hard after every question is
answered — is where an unsettled question waits. `/fill-ready` § "Above the junior
pools" owns the split, and `/make-decisions` drains the `needs-decision` queue
daily; `/find-big-wins` reads it as evidence but never removes the label.

One is stated **where it binds**, because it will stop a change you might
otherwise make:

- **Whether a compliance detector follows the router's paraphrase or the owning
  skill's contract.** The owning skill wins. What stays open is that these
  detectors remain uncalibrated, which is why §9.4 says not to quote a violation
  rate.

Before adding another, check it is not already refuted — ADR-0009 is a ledger of
questions that only look open.

---

## 11. Doc map — what is authoritative for what

| Question | Read |
|---|---|
| What is genealogical research, and what are all these words? | [`docs/gps-research-flow.md`](gps-research-flow.md) — **read this first** |
| How does a task get from issue to merge? | [`docs/task-lifecycle.md`](task-lifecycle.md) — the developer process (plan → attack → implement → verify → review). §0 "First day" above is the setup that precedes it. For skill-prose work, [`docs/skill-lifecycle.md`](skill-lifecycle.md) instead. |
| How do I build / run / test / deploy? | [`DEVELOPMENT.md`](../DEVELOPMENT.md) |
| What rule must I follow to make a correct change? | [`CLAUDE.md`](../CLAUDE.md) — the operating manual, auto-loaded every session |
| What does tool X do? | `docs/specs/<tool>-tool-spec.md` — **wins over this guide on conflict** |
| What tools / skills / agents exist? | [`docs/catalog.md`](catalog.md) |
| Which skill or agent runs when, and what does it read and write? | [`docs/skill-dataflow.md`](skill-dataflow.md) — every skill and agent in call order with its gate, its responsibility, and its reads and writes, plus the inverse view of who may write each section of persisted state |
| Why is it built this way? | [`docs/adrs/`](adrs/) — one decision per file, with the alternatives that were tried and rejected. Index in §0. For decisions with no ADR yet, the linked spec. |
| Has this idea already been tried and disproved? | [`ADR-0009`](adrs/ADR-0009-refuted-agent-design-claims.md), each ADR's `Alternatives considered`, and [`guardrail-enforcement-spec.md`](specs/guardrail-enforcement-spec.md) §9 "Options set aside" — three ledgers, all negative records. Plus [`ADR-0010`](adrs/ADR-0010-record-structural-bets-in-a-ledger.md)'s structural-bet ledger, where **only a `rejected` row is a bar** — its `set aside` and `deferred` rows record ideas nobody researched, and re-proposing one is expected |
| What is wrong with it, and what's next? | The **project board** — it is the register, and §9.4 and §10 here deliberately point at it rather than copy it. Read them for the handful of gaps whose *consequence* changes how you build, not for a list. There is no standing critique document either; the one that existed was retired 2026-08-09 because its priorities went stale faster than they were re-read. |
| Every guardrail, its instrument, its status | [`guardrail-enforcement-spec.md`](specs/guardrail-enforcement-spec.md) |
| The write boundary and the `extraction_append` lane | [`research-append-tool-spec.md`](specs/research-append-tool-spec.md) §11 |
| The persisted schemas | [`research-schema-spec.md`](specs/research-schema-spec.md), [`simplified-gedcomx-spec.md`](specs/simplified-gedcomx-spec.md) |
| The projection tools | [`project-context-tool-spec.md`](specs/project-context-tool-spec.md), [`research-query-tool-spec.md`](specs/research-query-tool-spec.md) |
| Per-agent contracts | [`gps-mentor-agent-spec.md`](specs/gps-mentor-agent-spec.md), [`record-structurer-agent-spec.md`](specs/record-structurer-agent-spec.md) |
| How do I write a skill? How does it get tuned, tested, and rebuilt? | [`skill-authoring-guide.md`](skill-authoring-guide.md), [`skill-lifecycle.md`](skill-lifecycle.md) |
| The eval harness — formats, workflow, run logs, CI rules | [`unit-test-spec.md`](specs/unit-test-spec.md) (the live format — [`unit-test-spec-v2.md`](specs/unit-test-spec-v2.md) is a **plan** for deferred features, not the format), [`e2e-test-spec.md`](specs/e2e-test-spec.md), [`e2e-testing-guide.md`](e2e-testing-guide.md), `eval/README.md`, `eval/CLAUDE.md` |
| Setup paths the harness can't reach | `docs/testing-guides/` — OAuth tokens, `.mcpb` install, gps-mentor |
| A user submitted a feedback zip | [`alpha-feedback-guide.md`](alpha-feedback-guide.md), then [`feedback-case-spec.md`](specs/feedback-case-spec.md) |
| The hosted web product | [`hosted-web-workbench-spec.md`](specs/hosted-web-workbench-spec.md), [`sandbox-provider-spec.md`](specs/sandbox-provider-spec.md), [`realtime-architecture.md`](realtime-architecture.md) (reasoning, not current state) |
| I'm a genealogist, not a developer | `eval/JUNIOR-WALKTHROUGH.md`, `eval/SENIOR-WALKTHROUGH.md` |
| What work is queued but not yet started? | The **Backlog column** on the project board. The repo's staging queue was retired 2026-08-02 and its 54 items became issues. Deferred work goes straight to an issue; there is no staging file. |
