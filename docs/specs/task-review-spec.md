# Task review spec

**Status:** live. Implemented by `.claude/agents/task-reviewer.md` (the reviewer)
and `.claude/skills/review-ready/SKILL.md` (the caller). This file is the source
of truth for *why* the gate is shaped this way; the two bodies carry only what
the model must do, because every line in them is billed on each invocation.

## 1. The failure it prevents

The team's developers are juniors working with Claude Code. Its failure mode is
not a stalled PR — it is a **green, plausible, wrong** one: the junior reads only
the issue body, Claude Code does exactly what it says, CI passes, and the change
is incomplete or commits the repo to a decision that was the lead's to make.

Nothing sat between `fill-ready` promoting an issue and a junior starting it. The
gate is that step. Its bar is not "is this issue reasonable" but **can one junior,
reading only this body, land a correct change and know that it is correct?**

## 2. Where it sits in the morning

`triage-standup` files issues into Backlog → `fill-ready` ranks them →
**`review-ready` gates the shortlist** → `fill-ready` promotes what passed →
standup hands the work out.

The gate runs **on the shortlist, before promotion**, not on the Ready column
after it. Both orders work, and the earlier one is cheaper for a reason worth
stating: `fill-ready` §8 requires a deep read of every issue it forms a view on,
and `task-reviewer` does the same read per issue in fresh context. Reviewing
after promotion pays for that read twice. Reviewing before it lets `fill-ready`
defer the promotion-candidate half of §8 to the agent and promote on the verdict.

Reviewing the standing Ready pool is still supported (`/review-ready` bare) and is
what a first run or a run after a gap does. It is not the steady state.

## 3. Verdicts and their apply paths

Exactly one verdict per issue. Every verdict has a write, or explicitly has none —
a verdict the caller cannot act on is a verdict that silently does nothing.

| Verdict | Means | What the caller writes |
|---|---|---|
| `ready` | A junior can land it today | The `reviewed` label. Nothing else. |
| `ready-after-edit` | Ready once the body carries the agent's text | Prepend the text; `reviewed`. |
| `needs-a-decision` | An open fork only the lead can settle, by the four-way test in 3.2 | Label `needs-decision` and `reviewed`; **no assignee**. Orthogonal to `senior` — carry both when the work would still be hard after the answer. Write the `## Decision needed` block into the body; `/make-decisions` splices the recommended option's pre-written text once it is chosen, and sends any other pick back through a fresh `task-reviewer`. The work behind the fork is frequently junior, so this is a request for one answer, not for a scarce person. |
| `senior` | Any trigger in the agent's `senior` list — green-and-wrong risk, cross-subsystem, inverts a mechanism, commits money or doctrine, or touches schema / credentials / a plugin-agent binding / an MCP tool contract / an ADR / anything hard to undo — **and still hard once every open question is answered** | Label `senior` and `reviewed`, keeping the `developer`/`genealogist` label that picks the lane; **no assignee** — the lead takes no issues and nobody is assigned here; seniors self-serve. Report to `fill-ready`; it ranks in its lane's Ready pool like anything else. |
| `stale-rewrite` | The premise moved; the issue asks for the wrong thing | **Replace** the ask with the agent's rewrite, keeping the original under `## Original issue`; `reviewed`. |
| `close` | No longer needed, already done, or refuted | `gh issue close --reason "not planned"` with the evidence. No label. |

### 3.1 `senior` is the only risk classification

`docs/task-lifecycle.md` used to carry a third tier, **Risky**, whose seven
triggers overlapped this row and whose consequence was that the lead reviewed the
junior's plan in a draft PR before code. It was retired in favour of this verdict
(ADR-0007 §2). Three reasons, in order of weight:

1. **This gate makes the same call earlier, with more information, and acts on
   it harder.** A `senior` verdict marks the task before anyone picks it up;
   the tier only gated a plan the junior had already been handed. It re-routes
   rather than parks — the item stays in Ready, ranked in its lane's pool, and
   the label is what tells a junior the card is not theirs.
2. **The tier asked the least-informed person to make it.** Its tie-break —
   "when in doubt, Risky" — converted junior uncertainty into a lead interrupt,
   which is the cost this gate exists to remove (§1).
3. **Nothing enforced it.** ADR-0007's Enforcement section says the tier and the
   plan are convention and no check blocks a PR that omits them.

Consequence: this row is now the **only** place a risk trigger is written down,
so the agent's list must stay complete. Four of the tier's seven triggers —
schema, credentials, plugin-agent binding, hard-to-undo — were reachable here
only by inference from the blast-radius pass and §9.4, and are now named.

The tier's blast-radius trigger ("more than about three modules") is kept here
and deliberately **not** mirrored into the lifecycle's stop rule: it is precisely
what Pass B #5 computes from the issue body, so it is triage's to catch, not
something a junior should re-derive mid-branch.

What the retirement gives up is stated in ADR-0007 §2's costs: this gate is now
the single point of risk classification. The backstop is the lifecycle's step-4
stop rule, which fires on the categorical triggers a junior can only discover in
the code. A stop is a defect report against this row.

**A developer's lack of confidence is not a trigger for this row.** It is a
property of the pairing between a person and a task, and this gate cannot see it
— it does not know who will pick the issue up. When a junior escalates because
they are unsure, the usual cause is that the body left the blast radius, the
verifying command, or an open decision implicit: a **Pass B** miss, whose right
verdict was `ready-after-edit` or `needs-a-decision`. Adding it here would
mis-attribute most instances and grow this list with entries nothing can check.
Two mechanisms carry it instead — the `ready` verdict names the part most likely
to need a senior, and `docs/task-lifecycle.md` § "Ask early" tells developers to
ask. Argued in ADR-0007 §2 Alternatives.

`stale-rewrite` is the one case that replaces rather than prepends, and it is why
the caller's "prepend, never replace" rule carries an exception. It is kept
distinct from `ready-after-edit` because the two carry different information to
the lead — one says the body is thin, the other says the board is wrong — and
from `close` because the need survives even though the ask does not.

### 3.2 What counts as a lead decision

`needs-a-decision` is earned only when at least one live option does one of
these four:

1. spends real money the card does not already budget (a subscription, a paid
   run on an eval slot the card does not already buy; a $7–25 run the card
   already pays for does not count);
2. sets or changes doctrine or precedent (a first of its kind, such as the first
   `person_warnings` tag not derived from FamilySearch's set; a rule other cards
   will cite; an ADR or spec rule change);
3. adds surface that is hard to reverse (a persisted `research.json` or tree
   field, an MCP tool parameter, a manifest shape);
4. contradicts or reinterprets an earlier lead ruling, or sits where the two
   nearest rulings point opposite ways.

Otherwise the reviewer decides and records it in the body as
`**Decided (review-ready, <date>): A, <consequence>.** B considered: <one
line>.`, and the verdict is `ready` or `ready-after-edit`. Two corollaries: a
question already ruled in the issue's comments is applied, never re-labelled;
and the label reaches the lead only, so a PR question for a senior reviewer is
an @-mention on the issue, not a label.

Why the test is this narrow, measured 2026-09-18 from the label timeline of the
20 open `needs-decision` items: 19 were labelled between 2026-09-14 and
2026-09-18, 16 of them by the `/fill-ready` and `/review-ready` runs and 3 by
`/merge-issues`. On the lead's read, 3 were already answered or misrouted
(one was labelled for a step he had approved two weeks earlier; one was
labelled three times to reach a senior reviewer), 11 carried a written
recommendation that was $0, reversible and precedent-free, and 6 were genuinely
his. He ratified the 11 in bulk. The old bar, "genuinely undetermined", let a
well-argued fork with an obvious answer through; the four-way test is what those
six had that the eleven did not.

## 4. Why an agent plus a skill

**A subagent cannot ask a question, and neither can the caller.** Everything
else follows from that.

The agent runs in fresh context and is gone before anyone answers. The caller is
whoever runs `/fill-ready` — the development manager, not the person who settles
architecture and doctrine. So the question has to survive both of them, in
writing, on the issue.

The reviewer must read one issue in fresh context — a second issue's reasoning
contaminating the first is the whole reason for one agent per issue rather than
one agent for the batch. But roughly a third of the issues in the first run
turned on a fork only the lead could settle. An agent-only design would have
guessed at those, confidently, which is the same failure the gate exists to
prevent, moved one level up.

So the agent surfaces the fork already shaped — header, question, options with
the consequence that decides each, recommendation first — **and pre-writes the
issue-body text for the recommended option.** By the time the answer arrives the
agent is long gone and the caller may be someone else entirely; applying that
answer must be a splice, not a rewrite by someone who did not do the reading.

It writes no body text for the other options. The agent's reading is done under
the recommended option's assumptions, so text for another option comes out as a
sketch whose site list was never checked, and splicing it hands a junior an
unvetted task. A pick of any other option goes back to one fresh `task-reviewer`
told the decision, and `/make-decisions` splices what it returns.

The caller then does the three things one agent cannot — merge identical forks
across issues into a single policy question, rank them, and drop the ones whose
answer would change nothing — and writes each survivor into its issue as a
`## Decision needed` block. `/make-decisions` presents them and records the
ruling.

## 5. The reviewed marker is a label, not body text

An issue is skipped on the next run when it carries the **`reviewed` label**. Two
mechanisms were tried first and are wrong:

- **A verdict in a comment.** The caller writes findings to the *body*, because a
  finding in a comment thread evaporates. A skip check reading comments looks
  where the verdict is not, so every run re-reviews the whole pool.
- **A dated marker as the body's first line, skipped unless `updatedAt` is
  later.** `updatedAt` moves on any comment, label, or assignment — not just a
  body edit — so any activity on an issue triggers a full re-review. And two
  skills write "the first line of the body": `fill-ready` Gate 3's reciprocal
  collision note and this marker. Whichever runs second displaces the other, and
  a position-dependent check misses it.

A label survives both, is visible on the board, and answers the whole question in
the `gh project item-list` call the caller already makes — rather than one
`gh issue view` per candidate.

The body marker is still written, for the human: the junior who picks the issue
up should see that it was reviewed and what was settled. It is prose for a
reader, not state for a machine.

Re-review is explicit: `/review-ready <N>`.

## 6. Scope: both unassigned pools

The candidate set is **every unassigned item in Ready** — `developer` and
`genealogist` alike. `--developer-only` narrows it to the old default.

This reversed on 2026-08-19. The prior scope was developer-only, on the argument
that the three passes are developer-shaped: blast radius from
`docs/architecture.md`'s "If you're asked to…" block, the command that verifies
the change, the what-nothing-checks exposure. That argument was half right and
the wrong half was load-bearing.

**What refuted it.** The fill that day gated six developer issues and zero
genealogist ones. Four of the six came back not-pickable, and two of those
carried checks that would have shipped **green and inert** — one validator that
passed on the very run it was written from, one that fired on runs which had done
real work. Meanwhile six genealogist items went to Ready on a single reader's
judgment with no independent read at all. Nothing about either failure was
developer-shaped: both were *a claim in a body that nobody had checked against
the artifact*.

**And the genealogist half is the more expensive one to get wrong.** A bad
developer premise surfaces when a test goes red. A bad genealogist premise
surfaces inside a paid `eval-skill` (at the `old-server` tag) run — $8–12, 45–65 minutes, plus a
genealogist's annotation pass — or not at all.

**The cost is real and is not disputed:** roughly double a fill's review spend,
~110k tokens per issue. That is what `--developer-only` is for. It is an escape
for a week when the genealogist half was gated already, not a default.

**A fixture-adjudication item will still often return "checked, clean" at full
cost.** That is accepted. The alternative — a second, shorter agent shaped for
fixture work (does the hint record exist, is the ark resolvable, is anyone else on
this fixture) — remains unbuilt and is still the better long-run answer; it is
listed in §8.

**`feedback`-labeled items are out of scope in every mode.** They carry
`genealogist`, so they would otherwise land in the fan-out, but they are user bug
reports filed automatically by the feedback endpoint — the body is a Drive link
and a `feedback-case` (at the `old-server` tag) command, and every question this agent asks
(staleness, refuted premise, blast radius, what verifies it) is answered by
working the case, not by reading the issue. Reviewing one costs ~110k tokens to
learn nothing. The triage they do need is `docs/alpha-feedback-guide.md`.

## 7. Measurements

**Counting the premise is part of the review, not a courtesy.** When an issue's
value rests on a population, the agent re-derives the number — *including when the
body cites none*. An uncited population is the claim the issue rests on, never
measured, and it is the shape that survives every other check: it reads as a real
problem, its reasoning is sound, and there is nothing to fix.

Zero instances is a `close`. The count and the command that produced it go in the
report, so the disposition can be re-checked in seconds rather than re-derived.

**Count the way the data is shaped, not the way it greps.** A request to heal six
drifted `research.json` keys survived every other check until someone counted. A
bare `grep` for those key names returned 50–70 files; a structured walk of the
objects that would actually carry them returned **0 of 90**, because `person_id`
is a correct key on `person_evidence[]`, `record_id` is correct on assertions, and
`notes` is correct on sources. The grep was counting valid data, and the request
closed `not planned`.

From the first run, 2026-08-02, over the unassigned `developer` pool:

- **~110k tokens per issue reviewed.** This is what makes the skip check
  load-bearing: re-reviewing a full standing pool of ~20 costs ~2.2M tokens for
  no new information. The fan-out is capped at 20 per run, and a run that hits
  the cap must name the candidates it did not review — a silent cap reads as
  "everything is clear" when it is not.
- **Eleven open forks surfaced; six were settled by the agent** from a spec, an
  ADR, or the code, and reached the lead as stated assumptions rather than
  questions. Nine issues at three questions each is thirty questions, and he
  stops reading at the fourth — so settling what is already answered somewhere is
  a first-class part of the agent's job, not a nicety.
- **Two issues asked the same question.** Both turned on
  "blocking, or warn-only against a frozen baseline?", and both agents
  independently recommended warn-only. Merging them was one question and two
  issues unblocked — the clearest evidence for the caller's cross-issue pass.

### Why Pass A #3 exists: read the mechanism before agreeing it needs building

Two cases from 2026-08-01 grooming, both of which changed the *disposition*
rather than a detail. They are why "already built" is a pass of its own and not a
line in the staleness check:

- **A value-matcher request** asked for "value-level ground truth" as a new harness mechanism.
  Reading `test_expected_classifications` showed the matcher already selected on
  `record_role` + `fact_type` + an `attribute` facet enumerated `"date" | "place"`,
  with normalization, list-of-alternatives and an `optional` flag — everything but
  the value comparison. A build became a ~15-line extension, and the *real*
  finding was that the test which motivated it declared no matchers at all
  (10 of 27 did).
- **A diminutive-search request** asked for diminutive name searching across "search". Reading the
  four search tools showed `record_search` already ships two candidate mechanisms
  (`.exact` is opt-in, plus unused `givenNameAlt` slots) and Ancestry handles it
  upstream — so half the issue was work nobody needed to do, and the half that
  remained sharpened: `fulltext_search` sets `m.queryRequireDefault=on`, which
  makes an unexpanded given name a hard *exclusion*, not a ranking miss.

## 8. Alternatives considered

- **A gate inside `fill-ready`.** Rejected: `fill-ready` already runs long, and a
  single context ranking twenty issues cannot also read each one's cited code
  without the later reads being coloured by the earlier ones. Fresh context per
  issue is the mechanism, and it requires a fan-out.
- **A `.claude/commands/` file**, matching how `/audit-rubric` and
  `/improve-skill` dispatch to their agents. Rejected: a command fires only when
  typed, and this needs to fire on "vet these before I hand them out". It is a
  second pattern for one job, knowingly — and ADR-0007 rejects the skill form for
  `/critique-plan` on the opposite ground (description matching can silently
  no-op). Both are right for their case; the repo has no rule that decides it.
- **One agent for the whole batch.** Rejected: cheaper, and it is exactly the
  contamination the fresh-context rule exists to stop.
- **Extending the fan-out to the genealogist pool.** Rejected until 2026-08-19,
  then **adopted** — see §6 for what refuted it. The narrower agent shaped for
  fixture adjudication is still unbuilt and is still the better long-run answer
  for that half of the pool.
- **Letting the lead's questions catch a hollow premise instead.** Rejected: a
  question is answered inside the frame it was asked in. On 2026-08-19 the lead
  ruled cleanly on a stale spec paragraph, and the agent then found the ruling was
  incomplete — the spec asserted the same false claim in three places, not the one
  the question named. Asking about every promotion also drowns the forks that matter:
  eleven promotions that day, seven forks worth his time.
- **A `premise-empty` verdict.** Rejected: `close` already covers it. What was
  missing was not a verdict but the *obligation to count*, which now sits in
  Pass A.

## 9. What nothing checks

- **The agent's read-only guarantee is prose.** `task-reviewer` holds `Bash`, so
  `gh issue edit` is reachable; only its Hard rules forbid it. This matches
  `rubric-critic` and `skill-improver`, which have the same shape. Claude Code
  subagent frontmatter has no `disallowedTools` equivalent to the plugin agents'
  deny list (`CLAUDE.md` → Cowork plugin agents).
- **Nothing checks that a `.claude/agents/` subagent's declared tools bind** —
  the same gap `docs/architecture.md` §9.4 records for plugin agents.
- **The trigger-disambiguation cases are not run.** The `evals/` sets under
  `.claude/skills/triage-standup/` are advisory: `build_eval_set.py` (at the `old-server` tag)
  derives its query set from `old-server:eval/tests/unit/` and resolves skills under
  `old-server:packages/engine/plugin/skills/` only, so it cannot see a hand-written set under
  `.claude/skills/`. They document the intended boundary; nothing enforces it.
  Wiring them is unplanned work that also asks whether they are worth keeping.
- **Nothing checks that a verdict was applied.** The `reviewed` label says an
  issue was looked at, not that the body carries what the agent supplied.
