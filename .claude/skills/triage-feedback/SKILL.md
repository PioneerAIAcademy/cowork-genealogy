---
name: triage-feedback
description: Use when the lead wants the kanban Feedback column worked — "triage the feedback", "work the feedback queue", "what feedback came in", "go through the feedback column", or a bare "/triage-feedback". Takes each untriaged alpha-feedback issue one at a time: reports what the tester said, verifies every claim against the bundle and the repo, checks whether an issue already covers it, and keeps a findings ledger so that every problem the tester reported or the bundle shows gets a disposition. It puts one of three verdicts to the lead for each finding: Not planned, fold into an existing issue, or Backlog with written instructions for whoever picks it up. The gate between the feedback endpoint, which files raw submissions into the Feedback column, and /fill-ready, which ranks and promotes what reaches Backlog. Proposes first and applies only what the lead approves; never starts the work it scopes.
allowed-tools:
  - Read
  - Bash
  - Glob
  - Grep
---

# Triage the feedback column

The feedback endpoint files every alpha submission into the **Feedback** column
labelled `feedback`. Nothing else reads that column: `/fill-ready` skips it,
`/review-ready` excludes it. This skill is the only thing that empties it.

**The `feedback` label means untriaged.** When an item leaves this column for
Backlog, the label comes off. That is the invariant `/fill-ready` depends on —
it treats a `feedback`-labelled item outside this column as a triage slip and
refuses to promote it.

**You propose, then apply what is approved.** No branches, no PRs, no code edits.
You have no `Edit` or `Write` tool on purpose.

**One item at a time.** Report, verify, recommend, wait for the verdict, apply,
move on. Do not batch the report and do not run ahead of the lead.

**Every problem gets a disposition.** Every complaint the tester made, and every
problem you find in the bundle that they did not, ends as one of four things:
filed as an issue, folded into an existing issue, refuted with the path that
shows it, or ruled out of scope by the lead. Nothing is dropped silently. That does not mean one new issue per
problem: fold wherever an issue already covers it, and put findings that change
the same file under the same eval run in one issue. The findings ledger (Section 2) is how you keep count.

## 0. The queue

```sh
PROJ_ID="PVT_kwDOC-DkVc4BUEYb"
STATUS_FIELD="PVTSSF_lADOC-DkVc4BUEYbzhBPBf8"
# Feedback 429222f8 / Backlog 0207fe08 / Not planned c44314b0

gh project item-list 1 --owner PioneerAIAcademy --format json --limit 3000 | jq -r '
  [.items[] | select(.status == "Feedback")]
  | sort_by(.content.number)
  | .[] | "\(.content.number)\t\(.id)\t\(.content.title)"'
```

Each item carries `id` (needed to move the card), `content.number`, `status`,
`title` and `labels`. **The list truncates silently at `--limit`** — if the row
count equals the limit you asked for, you lost rows.

**This full-board read is the expensive call.** It pages every card with full
issue bodies — about 30s, and a large share of the GraphQL points budget. Run it
**once** per run and work from that snapshot. Repeating it returns "API rate
limit exceeded" while `gh api rate_limit` still shows 5000/5000: that is the
points budget, not the hourly window, and it clears in minutes, so do not wait
for the `reset` timestamp. **Never re-read the board to check one card** — use
the single-card query in Section 6.

**Oldest first**, and **cap the run at about four.** Triaging one item properly
fills a quarter of a session, and the items past a higher cap get the shallow
pass this skill exists to prevent. The column is the queue, so an item you did
not reach is still there next run. Say how many are left when you stop.

Two items with timestamps a few minutes apart are usually one tester resubmitting,
not two bugs. Open both before triaging either.

**Group the queue by tester.** The issue body does not name the sender; only the
`From:` line of each bundle's `FEEDBACK.md` does. Extract each zip and read that
one line, then say which items share a tester when you list the queue. One
tester's bundles tend to share root causes, and a ruling the lead makes on the
first applies to the rest (Section 5). Do not read the rest of any bundle up
front: triage in order, and carry each ruling forward.

## 1. Report the feedback

The issue body carries the tester's own words — the five prose fields and their
`worked as expected` verdict. **Never triage from the body alone: read the bundle
first, every item.** The prose hides what matters. A tester's "it couldn't find the
entry" was a 403 on a Memories artifact, and a "yes, worked well" bundle had its
whole tree blanked by redaction.

The zip is at `~/Downloads/feedback-<timestamp>.zip`, named after `ZIP=` on the
body's make feedback-case line. If it is not there, stop and ask the lead to
download it from the body's Drive link. Extract it to the scratchpad with
`git show old-server:scripts/extract_feedback_zip.py > <scratch>/extract_feedback_zip.py`, then `python3 -I <scratch>/extract_feedback_zip.py <zip> <dir>` (`python` on Windows; not
`unzip`, which fails on non-ASCII names on macOS) and read:

- `_feedback/session-log.jsonl` and `_feedback/subagents/*.jsonl`: what the agent
  actually called, passed and got back. A Cowork bundle has none (its `FEEDBACK.md`
  says so); read the project state instead.
- `research.json` (`log[]`, `sources[]`, `plans[]`), `tree.gedcomx.json` and
  `starting-tree.gedcomx.json`: what the session wrote.
- `FEEDBACK.md`: the redaction and session-log notes. A redacted person's facts are
  gone, so compare person and fact counts before trusting the tree. Any other file
  in the bundle (a stray `.bak`) is a finding in itself.

Give the lead, in this order and nothing else:

1. **What the tester asked for**, in one line.
2. **What they say happened**, quoted where the wording matters.
3. **What they say should have happened**, and their `worked as expected` verdict
   — noting when the verdict says "yes" but the prose describes problems, which
   is common and means the prose wins.

## 2. Verify before you design anything

**Separate what the tester observed from what they concluded, and check the
conclusion against the repo.** Their observations are reliable — they were there.
Their diagnoses frequently are not, and a fix designed from a wrong diagnosis
builds the wrong thing. A refuted diagnosis routinely sits on top of a real
observation that is sharper than the report: "feature X is missing" where X ships
and works, but the project state that made them say it is genuinely broken.

For each claim, say which it is:

- **Confirmed** — you found the code, the doc, or the state that shows it.
- **Refuted** — the thing the tester says is missing or broken is present and
  working. Then ask what they actually saw, because something did happen.
- **Unverifiable from here** — needs a live session or a decision that the bundle
  cannot settle. Say so rather than guessing, but never call a claim unverifiable
  before you have read the bundle.

**Name the files you read.** A verdict with no cited path is an opinion.

**Record the model and effort.** Each assistant line in the session log carries
`requestedModel` and `effort`, and each subagent's `.meta.json` carries `effort`.
Compare them with `<build>:packages/engine/plugin/main-thread.json` (the main thread) and each
agent's own `model:` / `effort:` in `<build>:packages/engine/plugin/agents/`, at the bundle's build, and
say in one line whether the session ran as configured. That rules configuration
in or out before a prompt or a tool is blamed.

**Check a rule where it is enforced, not where it is written.** When a doc or an
agent body says X and the bundle shows not-X, find the code that should enforce X.
A rule that lives only in prose is itself a finding: `init-project` said "No ID,
no project" while `project_create` accepted a create with no person ID.

**Build the findings ledger.** One row for each complaint in the tester's text,
taken a sentence at a time from all five prose fields, and one row for each
problem you found that they did not report. Each row gets what was observed, your
verdict on it (confirmed, refuted, unverifiable) and its disposition. Show the
ledger to the lead with your recommendation. These are not dispositions:

- **"Another agent's job."** File it against that agent.
- **"Out of scope."** That is the lead's call. Put it to him as a question.
- **"Refuted."** That only holds with nothing real underneath. Name what the
  tester actually saw, and dispose of that.

## 3. Check whether an issue already covers it

**Before the expensive code read, not after.** One bundle routinely produces
several findings that are already filed, and without this step it becomes several
duplicate issues.

```sh
gh issue list --repo PioneerAIAcademy/cowork-genealogy --state open \
  --limit 400 --search "<the fix site, not the topic>"
```

**Search by fix site, not by symptom.** Issues that collide almost never share a
title — they want different lines in the same file. Read `**Touches:**` lines.
`/merge-issues` owns merge doctrine; use its verdicts, do not invent one here.

Search the open pool once, then stop. A second search rarely finds what the first
missed, and this skill is not the whole-board pass.

## 4. The three verdicts

Put one to the lead with a recommendation and the context behind it. He decides.

**Check every remedy before you recommend it, not when you write the issue.** Any
tool, agent or edit you propose must work on this input. Check its spec's limits,
what the bundle showed it doing, and the code at the fix site, including any hook
that denies the call. An `image_read` re-read was once written into an issue after
the same bundle's log had shown `image_read` refusing that page as too large. A
capability nobody has verified does not go to the lead or into an issue.

| Verdict | When | What you do |
|---|---|---|
| **Not planned** | Nothing to build: the agent behaved correctly, the lead has ruled the ask out of scope, the claim is refuted with nothing real underneath, or it is a duplicate submission of another feedback item. | Close with a one-line reason. The card moves itself. |
| **Fold into #N** | An open issue already covers it. | Comment on #N with what this case adds — a second instance, a new cost, a sharper repro. Then close the feedback issue pointing at #N. |
| **Backlog** | Real work nobody has filed. | Write the instructions below, relabel, and move the card. |

**A refuted claim is not automatically Not planned.** Ask what the tester saw
first — the observation under a wrong diagnosis is usually real.

**"Worked as expected: yes" is not automatically Not planned either.** Testers
tick it and then describe four problems. The prose decides.

**When one bundle holds several distinct problems, file one issue per problem**
and close the feedback issue pointing at all of them. Findings from one bundle
routinely belong to different lanes — a tool bug, a doctrine gap, a schema
question — and no one person can take them as a single card. Never leave one
issue holding N findings as rows. The exception runs the other way: findings that
change the same file, under the same eval run, go in one issue.

A verdict is per finding, not per feedback issue. One bundle can need a fold, two
new issues and a refutation. The feedback issue closes once every row of its
ledger has a disposition. If it holds a single problem, rewrite it in place and
send it to Backlog.

## 5. Writing the Backlog issue

The instructions are the product of this skill. Whoever picks the card up has
none of your context, and `/review-ready` will read it before a junior does.

**Retitle it first.** A submission is titled `[feedback] 2026-08-25T22:22Z`,
which is a filing stamp, not a task. It reaches Ready as an ordinary issue and
someone self-serves from that column by reading titles — and `/fill-ready`,
`/audit-board`, `/merge-issues` and `/merge-recent-issues` all rank, cluster and
search on them.
Give it the same shape as every other issue on the board: what is wrong, stated
so it can be recognised without opening it.

```sh
gh issue edit <N> --repo PioneerAIAcademy/cowork-genealogy \
  --title "<what is wrong, in a line>"
```

Write into the body:

- **`**Touches:**`** — the files the work would change, repo-relative,
  comma-separated, one line, near the top. This is what `/merge-issues`,
  `/merge-recent-issues` and `/fill-ready`'s collision detector search on later;
  an issue without one is invisible to every one of them.
- **What the tester saw**, kept as evidence — leave the reproduced prose in place.
- **What you verified**, with paths, and which claims you refuted.
- **What to do about it**, concretely enough to start: the approach, the files,
  and what would show it worked.
- **What is deliberately not in scope**, when a finding has halves that belong to
  different lanes.
- **`**Decided (lead, <date>):**`**, for any decision the lead made during triage:
  his answer, the option it beat, and why. A ruling made on one item binds the
  rest of the run. Apply it to every later item it touches, and say so where you
  do.

**A routing finding gets a single-ask fixture.** When the finding is about which
unit answered a message (the router skipped, the wrong agent, a bounded ask run
as a job), check `e2e-single-ask` (at the `old-server` tag) for a fixture of the same shape: an
empty folder or a seeded project, a person ID or none, the same owner. When none
has that shape, the written instructions say "add a single-ask fixture" from this
bundle's message (`docs/specs/e2e-test-spec.md` §16.2). One fixture per failure
shape, not per bundle.

**Prefer a tool rule to skill prose.** If the thing can be decided by reading the
project documents alone, it is a writer-tool precondition, where it binds
everywhere and cannot be argued with — that is ADR-0011's test, and a prompt
sentence is the fallback, not the destination.

**Do not design the fix past the point the evidence supports.** "Diagnose why the
gate did not fire, then add the guard" is a task. A guessed root cause written as
instruction is worse than none, because the next person implements it.

## 6. Applying an approved verdict

**Before you close the feedback issue, check the ledger against the tester's
words.** Re-read the five prose fields one sentence at a time, and confirm each
complaint maps to a row with a disposition. The closing comment lists every row
and where it went, an issue number, a fold target, or the path that refutes it,
so a later reader can see nothing was dropped.

**Not planned, or folding into an existing issue:**

```sh
# folding: leave the evidence on the issue that will carry the work
gh issue comment <N> --repo PioneerAIAcademy/cowork-genealogy --body "<what this case adds>"

gh issue close <FEEDBACK_ISSUE> --repo PioneerAIAcademy/cowork-genealogy \
  --reason "not planned" --comment "<why, or: covered by #N>"
```

Closing moves the card to Not planned on its own. Nothing else to do.

**Backlog:**

```sh
gh issue edit <N> --repo PioneerAIAcademy/cowork-genealogy \
  --body-file <(...)                       # the instructions written above
gh issue edit <N> --repo PioneerAIAcademy/cowork-genealogy \
  --add-label developer                    # or genealogist, by who does the work
gh issue edit <N> --repo PioneerAIAcademy/cowork-genealogy \
  --remove-label feedback                  # REQUIRED — the label means untriaged

gh project item-edit --id "<ITEM_ID>" --project-id "$PROJ_ID" \
  --field-id "$STATUS_FIELD" --single-select-option-id "0207fe08"
```

**Dropping the `feedback` label is not optional.** Leave it on and `/fill-ready`
reads the item as a triage slip and refuses to promote it, so the work you just
scoped never reaches anyone.

**Label by who does the work**, not by where the bug is: `developer` for anything
with a mechanical pass/fail — lints, CI, validators, harness, MCP tools, tooling
bugs. `genealogist` for fixture adjudication, record research, doctrine prose.

**Check the board write landed.** A `gh` token without the `project` scope fails
it while still reporting success, which looks exactly like it worked. Confirm the
column with this single-card query — never by re-reading the board:

```sh
gh api graphql -f owner=PioneerAIAcademy -f repo=cowork-genealogy -F number=<N> \
  -f query='query($owner:String!,$repo:String!,$number:Int!){
    repository(owner:$owner,name:$repo){issue(number:$number){
      number state stateReason
      projectItems(first:5){nodes{id project{number}
        fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}' \
| jq -r '.data.repository.issue
    | "#\(.number) \(.state)/\(.stateReason // "-") column=\(.projectItems.nodes[0].fieldValueByName.name // "none") item=\(.projectItems.nodes[0].id)"'
```

0.5s against 30s, and it returns the `<ITEM_ID>` the `item-edit` above needs, so
it replaces looking that up from the board snapshot too. After a close the card
reads Done for up to a minute, until project-status-sync moves it to Not planned.
Run the same query after that, and move the card yourself only if it is still in
Done.

**Never set an assignee.** People self-serve from Ready and the lead hands work
out at standup.

## 7. Report

Per item, as you go: each ledger row's disposition, and the issue numbers they
produced or landed on. At the end of the run: how many items you triaged, how
many findings they held, the split across the four dispositions, and how many
items are still in the column.

**Do not propose the work.** Filing it well is the whole job.
