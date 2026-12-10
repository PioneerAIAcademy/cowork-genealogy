# ADR-0010: Record every structural bet in one ledger, and treat only a researched rejection as a bar

> **Read before you:** run `/find-big-wins` · wonder what happened to a
> structural idea that was proposed and never filed · want to create a
> `docs/ideas/` folder or any other place to park ideas · cite a ledger row
> against a new proposal · re-propose an idea the ledger says was rejected ·
> add a row here.

- **Status:** Accepted
- **Decided:** 2026-08-09
- **Last updated:** 2026-11-02 (the next-run cards row accepted and done). Earlier on 2026-11-01 (four rows from that day's run: a main-thread tool allow-list set aside on magnitude; website fixture runs as panel runs set aside on direction; mocking below the tool rejected; retiring the next-run cards deferred). Earlier on 2026-10-20 (the plugin-shipped MCP server row probed: the server runs on the host but the bridge still renames it, and the remote connector of issue #3529 overtook it, so it is set aside on direction). Earlier on 2026-10-18 (three rows from that day's run: per-persona identity and the record-hint matcher truth set accepted into stage 2; moving the unit harness onto `claude plugin eval` set aside on direction). Earlier on 2026-10-05 (three rows from that day's run: computed proof tier rejected; research snapshot reach and one harness SDK set aside on magnitude). Earlier on 2026-09-29 (the proof-apparatus row decided per component: `gps-mentor` accepted, taking `proof-conclusion` or `research-exhaustiveness` off rejected). Earlier on 2026-09-27: the retire-Cowork row rejected (Cowork is the genealogists' local test bed); the plugin-shipped MCP server row set aside on magnitude and iceboxed
- **Deciders:** Dallan Quass
- **Supersedes:** —
- **Superseded by:** —
- **Applies to:** `.claude/skills/find-big-wins/SKILL.md`, `.claude/skills/fill-ready/SKILL.md` — *linted; keep current*
- **Related:** ADR-0009 (the refutation ledger), ADR-0007 (who writes the plan); `docs/architecture.md` §9.4

## Context

Every mechanism this team has for choosing work improves the next step.
`/merge-issues` merges the issues that exist down, `/audit-board` finds the best
handling of the rest, `/fill-ready` ranks them, `/review-ready` vets them. All of
it is a hill-climber, and a hill-climber cannot see a different hill. `/find-big-wins` exists to propose
changing the shape of the system instead, and it needs somewhere to leave what
it proposed.

Four facts constrain where that can be.

**An idea with no visible age does not get decided; it gets forgotten.**
ADR-0009 records the case: routing-as-a-tool was demoted to a P2 spike, and then
nothing aged it. It sat untouched for months, neither run nor dropped, because
"demoted to a spike" reads identically in week one and week twenty. Whatever
holds these ideas has to make elapsed time visible.

**A queue file is banned, by name and by any other name.** `docs/TODOs.md` was
retired 2026-08-02 and `CLAUDE.md` forbids reintroducing one "under any name."
The reason is on the record and is not about that particular file: a list of
pending items with no forcing function accumulates faster than it is read.
`docs/plan/` demonstrates the same rot inside a directory that has an owner and
a convention — two files there claimed work was "not yet implemented" for weeks
after it shipped, and eight files that were not plans at all had to be moved
out of it.

**Only the ADR tier has a lint.** `adr-links.test.ts` fails CI when a path cited
in a live section stops resolving, and requires every ADR to appear in the
architecture guide's index. No other documentation tier in this repo notices its
own staleness.

**Two very different things end up in the same list, and conflating them is the
expensive mistake.** An idea can leave the pipeline at either of two points, and
they carry opposite weights:

- It was **proposed and not researched** — most commonly because the lead had
  five deep reads that week and this was the sixth. Nothing about the idea was
  tested. Recording that as a rejection would refuse a good idea on the grounds
  that someone was busy, which is precisely the failure ADR-0009's own rows
  illustrate: "431 lines of prose" was a wrong number, not a wrong direction,
  and "the single largest unanchored rule we own" was never measured at all.
- It was **researched and rejected** — a probe ran, or a design was worked
  through with the lead, and the answer came back no. That is real evidence, it
  cost real time, and re-deriving it is exactly the waste ADR-0009 exists to
  prevent.

A ledger that treats those the same is either a veto list that suppresses
untested ideas, or a suggestion box that lets settled questions come back
forever.

## Decision

**Keep one table in this file — one row per structural bet, carrying a verdict —
and make the verdict, not the row's existence, decide whether an idea may come
back.**

Every idea `/find-big-wins` proposes gets a row, including the ones the lead
never reached.

| Column | Holds |
|---|---|
| **First proposed** | The date it was *first* proposed. Never changes, including across re-rankings — this is the column that makes age visible |
| **Claim** | One clause. The bet, not the reasoning |
| **Verdict** | `accepted` · `deferred` · `set aside` · `rejected` |
| **What was learned** | For `rejected`, the reasoning — this is the whole payload of the row. For `set aside`, one clause plus a **direction** / **magnitude** / **arithmetic** tag. For `accepted`, what the research found. Empty while `deferred` |
| **Issue** | The issue number, once the research has produced one |

### What the research produces is an issue, not a plan

An `accepted` idea is worked through by the lead and Claude, and **the artifact
that comes out is a finished issue body** — well-scoped, detailed, and assigned to
a named person. Not a design doc, not a `docs/plan/` file, not a plan.

| Who | Owns |
|---|---|
| **The lead**, in the research pass | The issue body: the constraint, what the probe measured, what was ruled out and on what evidence, the acceptance check, the blast radius |
| **The assignee** | The plan and the implementation — `PLAN.md`, `/critique-plan`, the PR (`docs/task-lifecycle.md`, ADR-0007) |

That boundary is load-bearing in both directions. Writing the plan into the issue
removes the step where the person doing the work thinks the problem through and a
critic attacks it, which is the whole mechanism ADR-0007 exists for. Omitting what
the research *learned* is the opposite failure: the assignee re-derives a probe
they never saw, and the reasons things were ruled out are exactly what evaporates.

### The four verdicts, and which of them is a bar

| Verdict | Reached | May it be proposed again? |
|---|---|---|
| `accepted` | Researched with the lead and turned into an assigned issue | n/a — it is work now |
| `deferred` | Not reviewed this run | **Yes** — carried forward and **re-ranked** against fresh ideas next run |
| `set aside` | Considered at proposal stage; **not researched** | **Yes.** The row is a record of what was looked at, not a refusal. A re-proposal carries a higher burden than a fresh idea — name what changed, or bring a materially different design — and must state whether the *direction*, the *magnitude* or the *arithmetic* was the part that was wrong |
| `rejected` | **Researched** in stage 2 and rejected, with reasoning | **No.** Do not re-propose, and do not re-derive it. This row is a bar, and it is the only one that is |

**`rejected` is the only verdict that closes a direction**, and it is earned by a
deep dive rather than by a busy week. That asymmetry is the whole design.

Three rules keep the table from becoming the thing it replaces:

1. **A row holds one clause, never content.** The exception is `rejected`, whose
   reasoning *is* the payload and may run to a few sentences. Everything else —
   the design, the probe, the acceptance criteria — lives in the stage-3 issue.
   Prose growing inside an `accepted` or `deferred` cell is the smell.
2. **`deferred` is re-ranked, not queued.** Every run, `/find-big-wins` pulls the
   deferred rows back into that run's ranking against fresh ideas. An idea does
   not keep its position, and there is no order in this table.
3. **Carried more than twice is a finding.** The skill reports it ahead of its
   proposals, and the outcome is a decision either way — `set aside` if it keeps
   losing on merit, or a capacity finding about the review ceiling if it keeps
   not being reached. Nothing sits in `deferred` indefinitely, which is exactly
   what the spike did.

**Rows are never deleted.** A `deferred` row's verdict is updated in place when
the lead decides; its first-proposed date is not.

**`/find-big-wins` writes its own rows.** The skill holds `Edit` for this file
and nothing else. It also holds `Bash`, so nothing mechanical keeps it inside
that grant — the scoping is prose in the skill's own body. The alternative was a
paste-ready row the lead applied by hand, which makes the ledger's completeness
depend on a manual step at the end of a long session.

### The ledger

| First proposed | Claim | Verdict | What was learned | Issue |
|---|---|---|---|---|
| 2026-08-23 | Stop gating a skill edit on a paid eval run plus an annotation pass | rejected | Committed run logs are converged states — the failing intermediate runs the gate exists to catch never enter the corpus, so no measurement over them can price the gate. The between-run figures that motivated this (14% of test outcomes flip, 5% of dimension scores move, both under the record-extraction suite's measured 22–26% / 9–17% same-code noise floor — the only suite where a floor has been measured) measure convergence, not the gate. The annotation half was re-measured separately and is improving, not failing: the 5-test sampler (PR #1637, 2026-08-15) cut median rows per pass 72→35 while raising the score-disagreement rate 0.3%→4.2% and cutting "agree with all" passes 74%→30%. The flat-dimension finding (104 of 170 dimension keys never vary) falls to the same selection effect — "always 3" is equally consistent with authors fixing the 1s before landing, and `judge-report` (at the `old-server` tag) cannot tell the two apart | |
| 2026-08-23 | Per-subagent `effort` shipped upstream; the repo still records it as session-wide | accepted | **Researched 2026-08-25 — it binds.** Live probe: `{"level": "low"}` on four `record-extractor` calls in Cowork against a `high` session, and a pinned agent at `low` beside an `xhigh` main thread in Claude Code. Also in the pinned SDK's `AgentDefinition`. No new issue — the work it unlocks is already issue #1136's, and the four stale sites are PR #1887 | #1136 |
| 2026-08-23 | Have the plugin self-report its resolved tool roster instead of testing binding from outside | accepted | Six issues are one mechanism, not the ten first claimed; three held under `cluster:tool-binding` and three run ahead; buys a repeatable per-mode check, not CI coverage | |
| 2026-08-23 | Production telemetry as one bet across four issues | rejected | **Re-ranked 2026-09-07 in a client-side form and killed by the probe the same day.** The form: read the Cowork transcript from the host's own session store into the feedback bundle, so the transcript-only detectors reach the 15 of 38 bundles that are blind today, with no server storage and no custody change. The probe, on the lead's Mac: `~/Library/Application Support/Claude/local-agent-mode-sessions/<org>/<user>/local_<id>/audit.jsonl` **is** exactly the transcript the adapter reads — Claude Code session JSONL, `tool_use` blocks with arguments (66 of 89 tool-call nodes in one file), `Agent` calls, a `local_<id>/.claude/projects/…/subagents/` tree beside it, every line HMAC-signed against a sibling `.audit-key`. But all 13 such sessions date 2026-05-07 to 2026-07-06, and nothing session-shaped has been written under `~/Library` since: every Cowork session on this machine since July is a remote session (`remote-session-spaces.json`, updated 2026-08-25, maps `session_…` ids to the e2e-project folders) and leaves no transcript on the host. The mechanism existed and the platform withdrew it; the desktop viewer cannot bundle what is not on disk. The server-side form (issue #1054) stays iceboxed by the 2026-09-01 ruling. Correct this row only if a current Cowork session is shown to write a transcript on the host again | |
| 2026-08-23 | Replay the guardrail detectors over feedback-bundle session logs | accepted | Yields production examples, not rates — the half of ADR-0009's satisfiability constraint that binds | |
| 2026-08-23 | Delete the dead `flaky` field and settle the six warn-only checks | set aside (magnitude) | Direction right, but the first scoping undercounted: `flaky` has TypeScript consumers in `eval/app/` (`lib/types.ts` declares it **required**, plus `lib/compare.ts` and the results page's badge), so removing it crosses a package boundary and that app's own CI job. Not a harness-only edit | |
| 2026-09-07 | Move the paid unit run off the PR onto a scheduled run on main, the annotation pass following it | set aside (direction) | Each PR owner tests their own change; a gate that main carries moves that responsibility off the author | |
| 2026-09-07 | Delete every flat rubric dimension in one sweep, and exempt a removal-only rubric diff from the paid run | set aside (direction) | Falls to the 2026-08-23 rejected row's selection effect: the dimensions that break on a skill edit are fixed before the PR opens, so a committed log cannot show them varying. 73% of rubric gradings sit on flat dimensions today, and that figure is the effect, not the evidence | |
| 2026-09-07 | A standing weekly e2e panel, at least four runs a week, filed as a recurring issue and run by someone other than the lead | accepted | Runs fell from 43 a week to 1 over seven weeks while every corpus report reads a two-run window; the lead wants month-over-month comparison, so the panel repeats. Stage 2 settled the mechanism: a board skill the lead runs weekly files one issue per run, unassigned, for any genealogist to take | #2278 |
| 2026-09-07 | Delete the paired routing skills once a direct-agent eval arm (issue #2246) exists | accepted | **Researched 2026-09-21.** `/research` already spawns all three agents directly (`old-server:packages/engine/plugin/skills/research/SKILL.md` §"What to do" at `502864e0`, landed in #2075/#2662), so the routers — `person-evidence` 3.1 KB, `proof-conclusion` 4.8 KB, `research-exhaustiveness` 5.1 KB — are vestigial. `record-extraction` is excluded by the lead, and is not one of these anyway: it has no agent of its own and batches `record-extractor` per record. A first pass read this row as *rejected* on #2246's "both routes are live" and its 2 of 4 e2e figure; both predate #2662 | #2738, #2821, #2822 |
| 2026-09-21 | The e2e outcome gate vetoes on ungraduated shadow checks, so it grades nothing | accepted | 42 of 45 post-v1 runs fail compliance and 23 of those are genealogically `pass`; the largest arm's precondition is satisfiable by 6.7% of links. No data is lost — the verdict is stored, separately reported, and `runlog_prefix` already keys the commit decision on it — so this is scoped to the gate, not the detectors | #2733 |
| 2026-09-21 | Cross-cutting parents cannot clear Gate 4, which is keyed to the per-skill eval slot | set aside (magnitude) | Deadlock is real — all 13 parents in Backlog, 16 slots at queue ≥4 after `/merge-issues` — but "unschedulable by construction" overstates it at 9 days old, and issue #2621 owns the mechanism. Folded there as a comment | |
| 2026-09-21 | Preload agent reference material with the `skills:` frontmatter field instead of inlining it | set aside (magnitude) | **The capability is real — probed 2026-09-21 on Claude Code 2.1.278, and that result stands whatever happens to this row.** A plugin agent preloads a plugin skill's full body at startup under both the bare and the namespaced name, the control with the field removed comes back absent, and a typo'd entry fails silently (so any future use owes a packaging lint). Cowork untested. What was overstated is what it buys: preloading costs the same tokens as inlining, so it is a duplication fix rather than a size fix, and ADR-0012 already routes every `references/` passage into the tool, onto the wiki, into the body or out — leaving preloading no population. Cross-agent sharing measures 0.2% (384 bytes across 246 KB of agent bodies), and the 9-way `places-guidance` copy is tool-usage doctrine bound for a tool description, not shared craft. **Revisit when** a `cluster:wiki-move` card cannot land because the wiki lacks the content — ADR-0012's route 3 demands a measurement in exactly that case, and that measurement is the trigger | |
| 2026-09-01 | Deliver per-record-type craft on a call the extractor already makes, instead of a file it cannot read | accepted | **Researched 2026-09-01 by one paid probe ($9.37, 28 tests) — the channel is authoritative, not merely reliable.** A `craftNotes` array on `project_context` overrode the census informant table on 289 of 289 eligible assertions, against a baseline of 0 of 1,638 over six runs. The delivery arm **missed** its pre-registered ≥25-test gate at 24, one test having aborted on a harness error. So the split, not the channel, is the result: what must hold goes in a writer-tool precondition (ADR-0011), because a later payload overrides the body completely; this channel carries only craft the body is silent on. Arms, thresholds and limits: #2153 |
| 2026-09-27 | Take the formal proof apparatus (proof-conclusion, research-exhaustiveness, gps-mentor) off the default research path | accepted | For `gps-mentor` only, decided per component on 2026-09-29: the mentor becomes on-request; the other two are the `rejected` row below | #2951 |
| 2026-09-27 | Take `proof-conclusion` or `research-exhaustiveness` off the default research path | rejected | Researched 2026-09-29 on the September e2e corpus. `proof-conclusion` resolves the question, owns `project.status`, and was the only writer of 5 of 34 recalled required findings (4 of 18 passing runs drop to partial without it). Two cheaper replacements lost. A `conclude` tool called by the orchestrator is cost-neutral once the main thread re-reads evidence it does not hold, and it puts tier judgment in the context with the worst measured compliance. Handing the agent its evidence as arguments costs more main-thread output than the reading it saves. A rule to skip `research-exhaustiveness` has to run before the answer exists; it exempts about a quarter of questions for about 2% of wall clock, and it caps the best-evidenced answers below the pieced-together ones. Still open: `research-exhaustiveness` concluding in its own stopping spawn, weighed on #2539 after Waves 1 and 4 | #2951 |
| 2026-09-27 | Retire Cowork as a runtime and move every tester to the hosted path | rejected | Researched the same day. The real recurring saving is small: the blocking Cowork check on each feedback fix, the 60 s bridge ceiling, and Electron upkeep. The spelling and issue-mention counts that motivated it were proxies. What decides it is that Cowork is the only way genealogists can test the built product locally on their own branch (the final step of `alpha-feedback-guide.md` and `skill-lifecycle.md`). Every replacement is worse: a per-branch hosted preview is real build work, a shared staging deployment queues PRs, and the local prototype stack needs Docker and a developer's setup. Lead ruling: keep Cowork, period. Correct this row only if a hosted path lets a genealogist run their own branch without that setup | #2952 |
| 2026-09-27 | Ship the MCP server inside the plugin so the plugin, not the registrar, names it | set aside (direction) | **Probed 2026-10-19/20 in Cowork on Windows, and that result stands whatever happens to this row.** A `.mcpb` inside the plugin never starts. A plain `command` entry runs on the host and its tools work, but only as a single esbuild bundle, because the uploader rejects any path containing `@` and so cannot take scoped `node_modules`. The bridge renames it too: the prefix is `mcp__remote-devices__plugin_genealogy-research_genealogy__`, and Claude Code's `mcp__plugin_…` spelling is refused at agent spawn. Agents would still carry three spellings, so the gain left is one install for testers, which losing the OpenRouter `user_config` dialog partly cancels. Overtaken 2026-10-20 by the remote connector (issue #3529): testers keep the local `.mcpb` and end users point Cowork at the remote server, so the one-install gain helps nobody. **Revisit when** issue #3529 fails and end users must install the server locally | #2954, #3529 |
| 2026-10-05 | Compute `proof_summaries[].tier` in the writer tool from the evidence instead of arguing it in prose | rejected | Researched 2026-10-05 on 185 annotated e2e runs. No ground truth exists to compute against: annotator labels grade a finding's correctness, not its tier, and a correct answer at `probable` is sound GPS. The ingredients are policy artifacts: 438 of 694 sources are `derivative` mostly because extraction never reads the image, independence is not readable from the fields (#2943), and the exhaustiveness input is being replaced (#2539). A mechanical rule agreed with only 10 of 30 written `proved` summaries and picked all-true runs less often than the agent (48% vs 60%). The computable parts already exist as writer ceilings in `research-append.ts`. The lead kept a "2+ distinct sources" floor for `proved`; only 1 of 35 corpus `proved` summaries lacked it (2026-07-03, none since), so no issue was filed | |
| 2026-10-05 | Embed only the agent bodies a research test actually runs in the research snapshot | set aside (magnitude) | Same observation the issue #2890 closure (2026-09-25) declined. Frees 4–5 of the queue-10 slot's holders, not 7; a research run costs $0.58–$1.13; no agent-body change ever moved a research grade; issue #2738 empties the live set anyway | |
| 2026-10-05 | One SDK version for the eval harness and the hosted path | set aside (magnitude) | A version bump, not a bet: the harness runs CLI 2.1.139 against hosted 2.1.220, but no shipped frontmatter uses a fix between them and the ADR-0004/0005 incidents were Cowork's loader. Folded into issue #2488 as a comment | #2488 |
| 2026-10-18 | Decide identity once per record persona, not once per assertion; the server writes any per-assertion rows | accepted | Probed 2026-10-18: confidence or conflict varies in 36 of 752 hosted persona groups (4.8%, under the 10% kill bar). The win is refused writes, not call count. Blocker: 18% of hosted rows carry `record_persona_id`, the gap that made ADR-0009 key the attestation on the assertion | #3552 |
| 2026-10-18 | Score the adjudicated record-hint fixtures with `same_person` as a zero-model truth set for the matcher | accepted | Probed 2026-10-18 on 85 clean labels: AUC 0.491 as the engine runs today and 0.683 with the hint persona first, because the matcher scores the record's first persona. The persona-order fix is PR #3555. Needs a FamilySearch login, so it cannot run in CI | #3553 |
| 2026-10-18 | Move the unit eval harness onto `claude plugin eval` | set aside (direction) | Not researched. Blocked as it stands: no custom-code graders for the 38 validator modules, mocks keyed to a plugin-declared server (issue #2954), and no live writer tools beside mocked searches on one server | |
| 2026-11-01 | Give the main thread an allow-list of tools instead of a deny-list | set aside (magnitude) | Mostly shipped as issue #3528's agent-only deny (2026-10-30); what is left is `person_read` and `source_attachments` refusing a main-thread call with no project, a tool rule for issue #3768, unmeasured until feedback arrives from an alpha build carrying #3528 and PR #4037 | #3768 |
| 2026-11-01 | Grade website fixture runs automatically and count them as e2e panel runs | set aside (direction) | They are already a required one-shot check on each newly resolved record-hint fixture, graded by the genealogist who resolved it; one interactive run per fixture shows no trend and cannot join the autonomous panel | |
| 2026-11-01 | Mock below the tool in the unit harness, so a server contract change lands once | rejected | Researched 2026-11-01 over the 36 non-merge commits since 2026-09-01 that changed both `eval/harness/harness/mock_mcp.py` and engine source. The premise — that the mock re-implements the server's contract in Python — is false: 22 add a node bridge that runs the real compiled engine code (staging, ranking, surname hints, the timeline and `project_create` handlers), most of the other 14 add one registry line mapping a tool to its compiled export, and about 3 restate engine logic in Python (`echo_query`, `_attached_record_ids`, score shaping). The mock already sits below the tool for everything after the fetch, so what remains is about one wiring line per new tool. Argument validation ahead of fixture matching (issue #3947) is a one-call fix and stays an ordinary issue | |
| 2026-11-01 | Retire the `next run:` cards and the `cluster:next-run` label, leaving `slots.py` as the record | accepted | Done directly 2026-11-02: nothing but `/audit-board`, their only writer, read them; none was rebuilt after 2026-10-18; the people scheduling paid runs did not use them | |

## Alternatives considered

| Option | Why rejected | Evidence |
|---|---|---|
| **A `docs/ideas/` folder** | It is a queue file with a directory around it. `CLAUDE.md` bans reintroducing one "under any name" after `docs/TODOs.md` was retired, and `docs/plan/` shows the failure mode inside a directory that *has* a convention — two files claimed pending work that had shipped, and eight non-plans had to be moved out. It would also be the only place in this list with no lint | `CLAUDE.md` § "Work you find along the way" for the ban on a queue file under any name. The `docs/plan/` failures are recorded here and in ADR-0007; `CLAUDE.md` carries only the rule |
| **Add the table to ADR-0009** | Different contract, and mixing them breaks the one that works. ADR-0009 is scoped to agent-design claims **refuted by measurement**, and owns the six-constraint list for the `same_person` write boundary; three consumers read it as a do-not-re-derive guard. A `deferred` or `set aside` bet nobody has tested is not a refuted claim, and filing it there would make that guard read as a veto over untested ideas | ADR-0009 § "Decision" and its "Read before you" line; `.claude/agents/task-reviewer.md` and ADR-0006 both cite it as a guard |
| **Treat *every* row as a record, never a bar** | The first draft of this ADR. It is right for `deferred` and `set aside` and wrong for `rejected`: a rejection that cost a probe and a working session is evidence, and re-deriving it is the exact waste ADR-0009 was written to stop. Splitting the verdict was cheaper than either extreme | ADR-0009 § "Context" — claims "came back, proposed again, by a different reader, from the same evidence, because nothing recorded that they had already been tried" |
| **Treat every row as a bar** | Suppresses ideas on the grounds that the lead was busy. Most rows will be `deferred` against a five-per-week read ceiling, and ADR-0009's own tables show how often the thing refuted was a number rather than a direction | ADR-0009 rev. 1 table: "431 lines" was the whole file against a 17-row table; "the single largest unanchored rule we own" was unmeasured |
| **Leave it in the skill's report only** | No memory across runs. The skill would re-derive every carried idea weekly, which is the expensive half of the pass, and an unreviewed idea would age invisibly — the precise failure ADR-0009 records for the routing-as-a-tool spike | ADR-0009, rev. 1 table: "Demoted to a P2 spike" that was never run |
| **A GitHub issue per idea, with an `idea` label or a board column** | An untested bet with an issue number reads as a commitment, and `/fill-ready` would rank it against real work every day and it would lose every day. The board already carries 217 open issues; the pool that exists for *decided* candidates with no scheduling decision is `icebox`, and these are a stage earlier than that | `.claude/skills/review-icebox/SKILL.md` § "Review the icebox"; `gh issue list --state open --limit 500 -q length` → 217 on 2026-08-09 |
| **Freeze rows, classic-ADR style** | A `deferred` row exists to be updated — that is its function. Freezing would force an append-only history of the same idea across runs, which is the shape `docs/adrs/README.md` rule 3 rejected for exactly this reader | `docs/adrs/README.md` rule 3 |
| **Require a headline metric before a row is written** | It filters out the structural ideas specifically. A consolidated guardrail system's win is one mechanism instead of four, which has no numerator | Argued, not measured — the failure it prevents is stated in `.claude/skills/find-big-wins/SKILL.md` § "The bar" |
| **Make the research produce a design doc in `docs/plan/`, which the issue then cites** | Two artifacts where one will do, and the second rots: `CLAUDE.md` requires a plan's `**Status:**` line to be kept current, and two plans there claimed unbuilt work for weeks after it shipped. It also blurs the boundary — a design doc written before assignment is most of a plan, and the plan is the assignee's | `CLAUDE.md` § "Repository layout", the `docs/plan/` entry; ADR-0007, which makes the plan the implementer's artifact |
| **Have the lead paste the rows in by hand** | Makes the ledger's completeness depend on a manual step at the end of a long working session, and an unwritten row is indistinguishable from a run that never happened. Granting the skill `Edit` scoped to this one table costs less | Argued, not measured; the risk it replaces is stated under Consequences below |

## Consequences

**Gains.** An idea that is proposed and not decided ages in public, with a date
that grows. The next run starts from a list instead of a re-derivation, which is
the expensive half of the pass. A researched rejection closes a direction once
and stays closed, while an untested idea stays live — so neither failure mode
this ADR's Context describes can happen quietly. And the table lands in the one
tier that fails CI when its pointers rot.

**Costs, knowingly accepted.** The table grows and is never pruned, so it gets
longer and less navigable, exactly as ADR-0009's does. This ADR also holds a
small amount of **live state**, which is not what the tier is for — an ADR
records a decision, and this one records a decision *and* the running consequence
of it. That was judged better than a fifth documentation tier or a second queue
file. Finally, `/find-big-wins` holds `Edit`, which is a wider grant than its
four sibling board skills have; the scoping to this one table is prose in the
skill's own body, and nothing mechanical enforces it.

**Risks.** The one that matters is a `set aside` row being cited to refuse a
re-proposal — the verdict split is the defence, and it is a convention nothing
can check. The mirror risk is a `rejected` row that was wrong: a rejection is a
claim like any other, and the reasoning column is what lets a reader disagree
with it on evidence rather than on instinct. Correct such a row in place with the
new evidence; do not delete it. Third, the table can drift into a queue if work
content leaks into an `accepted` or `deferred` cell.

## Enforcement

> `packages/engine/mcp-server/tests/packaging/adr-links.test.ts` — this file's
> required fields, every repo path in its **Applies to** and **Enforcement**
> lines resolving, and its presence in `docs/architecture.md`'s ADR index.

> `packages/engine/mcp-server/tests/packaging/doc-links.test.ts` — the citation
> to this file from `.claude/skills/find-big-wins/SKILL.md` must resolve, so
> renaming this ADR breaks CI rather than the skill's carry-forward step.

What neither catches: that a row was written after a run at all; that a
`deferred` row is being re-ranked rather than queued; that a `set aside` row is
being read as a bar; or that the skill's `Edit` grant stayed scoped to this
table. All four are conventions, carried by
`.claude/skills/find-big-wins/SKILL.md`.

*Linted: every path in this section must resolve.*

## Revisit when

> Rows are being written but nothing has reached stage 3 in two months — the
> ledger has become a suggestion box, and either the bar or the review ceiling
> is the real problem.
>
> Or: a `rejected` row is shown to be wrong. Correct it in place with the new
> evidence and flip the verdict; do not delete it, because the reasoning is what
> the next reader needs in order to see why it was reversed.
>
> Or: the table passes roughly 40 rows, at which point "read the ledger first"
> stops being a cheap step and the pruning question this ADR deferred has to be
> answered.
