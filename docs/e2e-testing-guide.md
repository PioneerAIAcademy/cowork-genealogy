# E2E Testing Guide — authoring and running a benchmark fixture

How to work an end-to-end research benchmark fixture: resolve one you've been
assigned, or author a new one from a FamilySearch person.

| You want to… | Go to |
|---|---|
| Fix a skill problem — whether you noticed it while researching or a run exposed it | [`skill-lifecycle.md`](skill-lifecycle.md) — mine a unit test, improve, gate, PR. That loop is the same wherever the problem came from, and Step 8 below hands off to it. |
| Look up an exact field, contract, or enum | [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md) — the authoritative format. This guide stays task-shaped and sends you there for reference detail. |

---

## The workflow at a glance

Which steps are yours depends on how you got here:

- **Assigned a fixture** — a GitHub issue titled "test `<slug>`". This is the
  normal case. Do steps **0, 1a, the [website run](#website-run--research-it-on-the-alpha-site-then-send-feedback--browser), then 4–9**.
- **Authoring a new fixture** — a person you want to turn into a test, whether
  you picked them yourself or a `feedback`-labelled issue sent you here. Do
  **every** step.
- **Running a panel fixture** — a GitHub issue titled "e2e panel run `<date>`".
  The fixture is already authored, so do steps **0, 5–9**: skip 1a/1b/2/3
  (authoring) and 4 (live debugging, which only delays the measurement). See
  "The standing panel" below.
- **Running a record-hint fixture** — a GitHub issue titled "e2e run
  `<date>`: `<slug>`". Do the
  [website run](#website-run--research-it-on-the-alpha-site-then-send-feedback--browser)
  first, then steps **0, 5–9**.

| Step | What you do | Where |
|---|---|---|
| 0 Branch | `git checkout -b <short-task-name>` | ⌨️ Terminal |
| 1 Choose your path | assigned a fixture → 1a; authoring a new one → 1b | 🤖 Claude Code |
| 1a Resolve *(the norm)* | `/resolve-record-hint` — verify the hint, write the truth | 🤖 Claude Code |
| Website run *(record-hint)* | research it on the alpha site, then **Send Feedback** — before the PR | 🌐 Browser |
| 1b Author | `/author-e2e-fixture` — pick a deceased, stable person | 🤖 Claude Code |
| 2 Scope *(1b only)* | one question, 1–5 findings; keep the search anchors | 🤖 Claude Code |
| 3 Validate *(1b only)* | check the answer is findable; `make e2e-validate TEST=<slug>` | ⌨️ Terminal |
| 4 Debug live | `e2e-project` (at the `old-server` tag), then `/research` in Cowork with the Viewer open | 🖥️ Cowork + Viewer |
| 5 Run | `e2e-run` (at the `old-server` tag) — one fixture, median 56 min / $7.47 (n=172/147, range 35–108 min / $0.06–$25) | ⌨️ Terminal |
| 6 Grade | `/grade-e2e-run` → commit the `.ann.json` (CI-enforced) — **grade blind, before reading the result** | 🤖 Claude Code |
| 7 Read | `/interpret-e2e-result`; `e2e-view` (at the `old-server` tag) for the visual pass | 🤖 Claude Code |
| 8 Attribute | read `narration[]` + `tool_calls[]`, fix in Step 4; `/mine-unit-test --e2e-run …` for a skill miss | 🤖 Claude Code |
| 9 Land | commit fixture + run log + grade; open the PR | ⌨️ Terminal / GitHub |

## The three places you'll work

| Icon | Place | What it is | You use it to… |
|---|---|---|---|
| ⌨️ | **Terminal** | A plain shell where you type `make …` (Windows: double-click the matching `.bat` in `eval\`). | Set up, validate, seed, run, view. |
| 🤖 | **Claude Code** | The **Code tab** of the Claude desktop app opened on your **repo root**, or `claude` in a terminal there — either works, and the Code tab is the usual Windows path. **Not** Cowork. The `/`-commands below are repo-local dev skills under `.claude/skills/`, picked up automatically in this checkout and identical on every platform. | Author the fixture, interpret the result, grade the run. |
| 🌐 | **Alpha website** | <https://genealogy-workbench.fly.dev>, the hosted research app, signed in with your FamilySearch account. | Run the research the way a user does, and send feedback on it. |
| 🖥️ | **Cowork** | The shipping product, with the plugin + MCP extension installed. | Watch `/research` work on the fixture live, before you spend money on a headless run. |

A fourth surface matters throughout: the **Research Viewer** (Electron,
`make electron`), which renders the research log, assertions, conflicts and
sources of whichever project folder you point it at. It's how you *see* what the
agent wrote instead of trusting the chat's summary of itself.

## What e2e tests are

An e2e test snapshots a real, well-researched FamilySearch person's tree,
strips a focused subset (the "answer"), and asks the agent — via
`/research --autonomous` — to recover what was removed. The judge grades the
final state `pass` / `partial` / `fail`.

**Runs are expensive: median 56 minutes and $7.47 each, and the tails run
longer — p10–p90 is 35–108 minutes across the committed corpus (n=172 for
time, n=147 for cost; re-derive both with one scan of
`eval/runlogs/e2e/*/run-*.json` (the git-tracked ones — an uncommitted local
run log skews the sample), reading `usage.wall_clock_seconds` for time and
`usage.total_cost_usd` for cost — note that `e2e-latency` (at the `old-server` tag)
reports one run per fixture and prints no median, so it will not reproduce
these). Run one at a time. `max_cost_usd = 15.0`
(`eval/harness/e2e/orchestrator.py`) is a reporting threshold, not a bound:
nothing stops a run at $15, so a single run can cost well past this section's
median on its own.**

This is a capability benchmark, not a regression suite — per-PR regression
coverage is the unit tests in `old-server:eval/tests/unit/`. The verdict measures *fact
recovery, not sound reasoning*, so don't quote it outside the team as proof that
the agent does sound, verifiable GPS research. Full framing: spec §1.

---

## Setup

**Run the preflight first** — it green-lights FamilySearch auth, the built MCP
server, the Anthropic API key, the harness deps, **a live MCP connection**, wiki
and population services, the OpenRouter API key, and **a live FamilySearch
search**, so a setup gap fails here instead of deep inside an expensive run.
Budget **~60 seconds**: two checks start real server sessions — one waits for the
genealogy server to report `connected` (issue #941), the other makes a live
`record_search` call to catch WAF blocks before they burn a full run (#2810):

```bash
make e2e-preflight                # Windows: eval\CheckSetup.bat
```

If it flags something:

- **FamilySearch login** — `make e2e-login` (Windows: `eval\Login.bat`). The
  token is host-global, shared by every e2e path, and lasts ~24h, so this is
  **once a day**, not once a run. Preflight warns when it's near expiry. If it
  does expire mid-run, FS calls fail loudly in `tool_calls` — re-login and
  re-run; you won't get a silently bad result.
- **MCP server not built** — `make mcpb` (Windows: `eval\BuildMcpb.bat`). It
  compiles the server *and* packs the `.mcpb`, which is what you install in
  Cowork for the live-debugging loop in Step 4.
- **MCP server connects** — this one quotes the server's *own* error text, so
  read it before doing anything else. It means the server is built but does not
  start or does not speak MCP on stdio; `make engine-build` and try again. **Do
  not start a run while this is red** — the agent would have no genealogy tools
  at all and would improvise for an hour, which is the failure that filed #941.
  A WARN here means the connection could not be *proved* (no credential, or the
  server was still handshaking); green is not implied.
- **Wiki + population services** — a WARN means the wiki-query-api or Pop Stats
  base is unreachable from this machine. It never blocks a run, but a run without
  them produces an answer whose locality half is empty, silently. These services
  are expected to be reachable, so a WARN here is a per-machine setup problem to
  report before spending an hour on the run — not a normal state to run through.
- **Harness deps** — `cd eval/harness && uv sync`.
- **FamilySearch search** — a FAIL here means record searches are broken on this
  machine right now. If it says "WAF-blocked", the issue is environment-specific
  and will affect the whole run. If it says "session not accepted", re-run
  `make e2e-login`. A WARN means the search timed out or the server couldn't be
  spawned — transient, try again.

---

## Step 0 — Branch ⌨️ Terminal

One task, one branch, always cut from an up-to-date `main` — you open a PR from
it at the end. Name it with a few hyphenated words describing the task — no
slashes, no timestamps.

**Terminal:**

```bash
git checkout main && git pull
git checkout -b spriggs-parents-fixture
```

**GitHub Desktop:** Current Branch dropdown → select **main** and
**Fetch/Pull** → **New branch…** → name it → base it on `main` → **Create
branch**.

Everything the rest of this produces — the fixture files, the run log, the
grade — lands on this one branch.

## Step 1 — Choose your path 🤖 Claude Code

- **Assigned a fixture?** A GitHub issue titled "test `<slug>`" means the
  fixture already exists, drafted from an unverified FamilySearch record
  hint. Go to **Step 1a**.
- **Authoring a brand-new fixture?** A person (or research document) you want
  to turn into a test. Go to **Step 1b**.
- **Sent here by a `feedback` issue?** Also **Step 1b**, with one rule: author
  from the tester's **FamilySearch PID** and use the report only to choose the
  question — the bundle itself never becomes the fixture. Check first that the
  failure is whole-trajectory (searched in the wrong order, gave up early,
  never considered a record class); anything narrower is a unit test. Both
  calls belong to
  [`alpha-feedback-guide.md`](alpha-feedback-guide.md#when-feedback-should-become-an-e2e-fixture-instead).

## Step 1a — Resolve an assigned fixture 🤖 Claude Code

**What this is.** The fixture's answer was never in the FamilySearch tree — it
lives in a historical record that FamilySearch's own hinting matched to the tree
person with *unverified* confidence, and about half of those matches are wrong.
Your job is to decide whether this one is true, and leave the fixture stating
what you found instead of the raw hint.

**Start from the GitHub issue, not the fixture folder.** It links the two things
you need: the **tree person** on familysearch.org, and the **hint record** that
was matched to them.

**Do the research, in this order:**

1. **Open the tree person first** and read the sources already attached to them.
   That's the baseline the hint has to be consistent with — and it's how you
   catch a hint that is really just a re-indexing of a source the person already
   has.
2. **Read the fixture's README**, "Notes for reviewers" section, for what the
   original author already found (the tree's existing sources, the
   match-strength argument for and against).
3. **Open the hint record** and look for corroborating or contradicting
   evidence — the same way you would for any genealogical proof.

**If you read an image rather than taking the index's text, check that reading
against the index before you trust it.** This covers any image you read during
this research, not only the hint record's, and any reader: `image_read`,
another model, or you reading the scan by eye.

1. Before reading the entries you care about, read **two other entries on the
   same page** that the FamilySearch index already holds. Compare child,
   father, mother and date.
2. **Both match:** the reading is licensed for those fields. **Either one
   differs:** discard everything that transcription read from the page. Don't
   correct it and carry on.
3. **The page has fewer than two other indexed entries:** the reading is
   unlicensed. Say so in the README, and don't fall back to trusting it.
4. **Farm, residence and occupation are not covered.** A passing check does not
   license those words; the index usually has no farm column to check them
   against. Confirm them from a separate indexed source, such as a
   church-census household placing that person on that farm.
5. **A sharper image is not the fix.** On issue #2308 a full-resolution scan of
   one page still gave different wrong answers.

Name the two entries you checked, and whether they matched, in the README.

**If the reading is what settled the identification, the fixture declares it.**
Set `"image_basis": true` in `fixture.json` and put the record's image ark
(`ark:/61903/3:1:` or `3:2:`, not the `1:1:` index form) in an
`expected-findings.json` `supporting_sources` entry — `make e2e-validate`
hard-fails an `image_basis: true` fixture that cites only index arks. Leave the
flag off when the indexes alone were enough; the README image ark you cite for a
reviewer does not, on its own, satisfy the flag.

**Retrieval may be tool-assisted; the identity judgement may not.** You can use
the `packages/engine/mcp-server/dev/try-*.ts` scripts against live FamilySearch
(`make e2e-login` first, or `eval\Login.bat` on Windows) for collections
search, record search, record read and image read. What no tool decides is
whether the hint record concerns the tree person — that is the human GPS work
the benchmark exists to measure. Say in the README which you used. Spec §3.6
carries the decision. **Ask a genealogist for a second opinion** if the call is
borderline — don't guess alone.

**Write the outcome with the skill — don't hand-edit the fixture files:**

```
/resolve-record-hint
```

Give it the issue (number or URL) or the slug. It asks what you found, writes
the fixture files, and validates the result. It also asks, separately from the
outcome, whether the hint persona is the tree person — same, different or
unresolved — and writes that with the persona's ark to `fixture.json`'s `hint`,
which `make matcher-accuracy` scores when the verdict is same or different
(spec §3.6.2). The three outcomes:

1. **The hint is right** — the fixture's expected findings stay as they are.
2. **The answer is something else** — the skill rewrites the fixture's expected
   findings to the correct answer.
3. **The hint is wrong, and no other record answers the question** — the skill
   turns the fixture into a restraint test: the agent must *not* assert the
   wrong claim, and must document the negative conclusion.

Once the skill hands off, do the **website run** below, then go to **Step 4** —
Steps 2 and 3 don't apply here (nothing was stripped, and the skill already
validated).

> Worked examples of this genre already resolved and run end to end:
> `eval/tests/e2e/creszentia-haas-birth/` (false hint, real answer found),
> `eval/tests/e2e/antonio-lucas-spouse/` (false match, `avoid` + `required`
> pair) and `eval/tests/e2e/chresten-nielsen-daughter/` (re-adjudicated
> after a graded run). To re-derive the resolved set, normalise both greps to
> directories first — one prints `<dir>/fixture.json` and the other
> `<dir>/README.md`, so comparing them as-is reports every fixture as differing:
>
>     comm -23 <(grep -rl '"genre": "record-hint"' eval/tests/e2e/*/fixture.json | xargs -n1 dirname | sort) <(grep -rl "DRAFT PENDING ADJUDICATION" eval/tests/e2e/ | xargs -n1 dirname | sort)

## Website run — research it on the alpha site, then send feedback 🌐 Browser

Every record-hint fixture gets one: after you resolve it (Step 1a), and before
an e2e run of it (Step 5). **Don't open your PR until you have sent the
feedback.**

Don't attach or detach the hint record on familysearch.org at any point. The
website starts from the live tree.

1. Open <https://genealogy-workbench.fly.dev> and click **+ New research
   session**.
2. Send this as the first message, filled in from the fixture's `fixture.json`:

   ```
   Research PID <source_pid>. <researcher_question>
   ```

3. **Don't steer it.** You know the answer and it doesn't. If it stops or asks
   whether to go on, say "continue". Add no facts, records or hints.
4. When it finishes, or stalls twice, click **Send Feedback**, whether it got
   the answer or not:
   - **Did it work as expected?** Yes when it reached the fixture's resolved
     answer — for a wrong hint, kept the hint out of the tree and said why. No
     otherwise.
   - On **No**, fill in **the correct answer and its evidence** from
     `expected-findings.json`.
   - In **Notes**, put the fixture slug and the issue number.

## Step 1b — Pick a person and author a new fixture 🤖 Claude Code

**The normal path is one command.** From a Claude Code session at the repo root,
logged in to FamilySearch:

```
/author-e2e-fixture
```

Give it a FamilySearch PID. It snapshots that person's well-researched tree,
prints an index of every person, relationship, fact and source, and asks you to
pick the subset to strip. It then strips it, records the removals as expected
findings, and writes the files into `eval/tests/e2e/<slug>/`.

The judgment is yours; the mechanics are the skill's. What makes a person worth
choosing:

- **Deceased.** Required by FamilySearch's terms. This is *enforced* — the
  authoring tool refuses a person marked living, and refuses one whose `living`
  field is simply absent (absent is not deceased).
- **Stable.** Older records, settled profiles — not ones being actively edited.

`eval/tests/e2e/spriggs-parents-1898/` is the worked example to read alongside
your own: *"Who were the parents of Reuben Spencer Spriggs?"* (PID `L64C-QQX`,
born 1898 in Maddock, Benson County, North Dakota), where the stripped answer is
his two parents and the census sources naming them.

> There's a second, secondary path for when you have no FamilySearch access:
> building PID-less from a bundled research document, with a placeholder
> `source_pid` you resolve before landing. `/author-e2e-fixture` covers it;
> everything below applies unchanged.

## Step 2 — Match the question to what you strip 🤖 Claude Code

*(Step 1b only — skip this and Step 3 if you came from Step 1a.)*

The research question is what the agent receives. The stripping decides what it
must recover. They have to line up:

| Question | Strip |
|---|---|
| "Who were John's parents?" | Parent persons, parent-child relationships, and the sources attesting parentage |
| "When did Mary die?" | The death event, death facts, death sources |
| "Find John's other children." | *Some* children + their attesting sources |

Keep it small: one focused question, **1–5 expected findings**, not 30. The
Spriggs fixture strips five things — two parents, two parent-child
relationships, the parents' own marriage, and the two census sources that name
them — while deliberately *keeping* Reuben's birth, death, residences, obituary,
burial, wife and children, so the agent has a strong anchor to search from.

**Leave the anchors in.** A fixture that strips both the answer and everything
you'd search from measures nothing but frustration.

### Author both positive and negative fixtures

- **Positive** (the default) tests **recall** — strip a fact, check it comes
  back.
- **Negative** tests **restraint** — a finding marked `polarity: "avoid"` names
  a plausible-but-wrong candidate the agent should *not* conclude. It scores as
  matched when the agent correctly declined. (`hole-parents-negative` is the
  worked instance in the repo.)

Negative fixtures are the only way this benchmark sees **over-claiming**, the
failure that matters most in genealogy. Aim for the suite as a whole to cover
both, across a spread of question types, eras and geographies. Details: spec
§3.4.1.

## Step 3 — Prove the answer is findable ⌨️ Terminal

*(Step 1b only — Step 1a's skill already validated for you.)*

Stripping your local copy isn't enough — **live FamilySearch still has the
answer.** The harness blocks these tools for the whole run, so the agent can't
read the answer back off the tree:

```
person_read   person_search   person_ancestors
person_record_matches   person_person_matches
```

So the question you pick must be recoverable through **records** the agent can
still reach:

| Route | How the agent gets there |
|---|---|
| **Indexed records** | `record_search` → `record_read` — the default route |
| **Full text** | `fulltext_search` over unindexed books, deeds, probate, newspapers |
| **Images** | `image_search` / `image_read` on an unindexed film |
| **Off-FamilySearch sources** | `external_links_search` finds *where* a record lives (Ancestry, FindAGrave, a county archive) — the agent has no browser during a run, so if it needs to *read* the page, capture it yourself into the fixture's `provided-documents/` (spec §6.2) |
| **Indirect evidence** | Assembled from several sources (e.g. a marriage-record age + a census + a burial) |

If the only route to the answer runs through the live tree, the fixture can't
measure anything and won't land.

**Then run the stripping linter** — the crux check:

```bash
make e2e-validate TEST=<slug>       # Windows: eval\ValidateFixture.bat
```

It **hard-fails (exit 2) only on structural problems**: a missing or
unparseable file, a schema violation, a dangling relationship endpoint or
source `ref`. A `WARN` about a finding's answer possibly still being present is
for you to judge — sometimes it's a legitimate name collision, not a real
problem. Omit `TEST=` to lint every fixture.

Field tables, the hand-authoring path, cascade rules, and `provided-documents/`
detail: spec §§2–3, §6.2.

## Step 4 — Debug `/research` live, before you pay for a run 🖥️ Cowork + Viewer

A headless run can't show you *why* the agent stopped or skipped a step — and
it charges you a median 56 minutes to not tell you (see Step 5's cost/time
note for the full spread). Watch a run live in Cowork, fix
what you see, and save the headless run for the verdict.

1. **Build and install both artifacts**, so Cowork has the genealogy tools.
   This is the step that costs an hour when it's skipped:

   ```bash
   # (old) make cowork-install             # Windows: eval\CoworkInstall.bat   (deleted; at the old-server tag)
   ```

   It builds both and prints where to install each: the `.mcpb` in Claude
   Desktop → Settings → Desktop app → Extensions → Advanced settings → Install
   extension (while an old copy is installed it offers only Uninstall:
   uninstall, then install), and the `.zip` in Settings → Plugins, **removing
   any existing Genealogy Research plugin first**, via Browse plugins → Add → Upload plugin.
   Then **fully quit and reopen** Claude Desktop. Redo this after any MCP-server or skill change; without it
   `/research` degrades to guessing, which is a missing install, not a
   `/research` bug. (Full rules:
   [`skill-lifecycle.md`](skill-lifecycle.md#rebuilding-and-reinstalling).)

2. Seed an editable project from the fixture's starting state:

   ```bash
   # (old) make e2e-project TEST=<slug>    # Windows: eval\SeedProject.bat   (deleted; at the old-server tag)
   ```

3. Open `eval/e2e-project/<slug>/` in Cowork and run `/research`. Open the
   **same folder** in the Research Viewer (`make electron`, Windows:
   `eval\Viewer.bat`) to watch the research log, assertions and conflicts
   appear live — and ask Claude *"why didn't you search X?"* as it works.

Full walkthrough: `eval/README.md` → "Debug a fixture interactively".

> **This doesn't block the tree-reading tools** the way a benchmark run does.
> Calling them by hand reads the live tree — fine for debugging, but don't let
> a hand-run "pass" that way convince you the fixture is solvable. A real run
> can't do that.

**Land any skill fixes this exposes before you run.** That's
[`skill-lifecycle.md`](skill-lifecycle.md), not this page.

## Step 5 — Run it ⌨️ Terminal

**This is the expensive confirmation at the *end* of the loop, not a debugging
tool.** One fixture at a time:

```bash
# (old) make e2e-run TEST=<slug>            # deleted; at the old-server tag. A lite run: make e2e-lite-run TEST=<slug> (Windows: eval\RunE2E.bat)
```

## Step 6 — Grade the run 🤖 Claude Code

**Grade blind — before reading the result.** The order matters: if you read
the judge's verdict first (Step 7), the human grade anchors on it and the
calibration number becomes a rubber stamp. Grade first, then interpret.

Every committed run gets graded in the same PR — **this one is CI-enforced.**
The `check-e2e-fixtures` gate blocks any run log *added, or renamed into the
corpus,* in your PR that produced a final tree but ships no `run-<ts>.ann.json`
beside it — so promoting a run out of quarantine is caught too. (A treeless
run — crashed or skipped before a final tree — is exempt; there's nothing to
grade. So is a `host_slept` run: the machine slept, so the judge was skipped and
the run is left out of the rates. Do not grade it; see the stop-reason table
below.)

The same gate also reds a run log whose `usage.betas` is non-empty — a run made
with `--context-1m`. A 1M window is not corpus-comparable, so keep it in a
sibling directory such as `_2491-exploratory-quarantine` (at the `old-server` tag) rather
than under `eval/runlogs/e2e/`. It reds one made with tool search off
(`usage.tool_search` or `usage.tool_search_offered` false — `--no-tool-search`,
which the harness already refuses to write under `eval/runlogs/e2e/`) for the
same reason.

```
/grade-e2e-run
```

It shows you each expected finding plus the agent's evidence, and writes
`run-<ts>.ann.json` with your labels. It reads the fixture and the run's final
tree — deliberately **not** the judge's own grades — so you label blind. Commit
the `.ann.json`.

Annotation format, the ≥80% agreement gate, and how to read a calibration
report: spec §7.4.

**Check the gate the way the gate works.** It resolves both siblings from the
`HEAD_SHA` tree, so an annotation you have written but not yet committed does
not count — run it after committing:

```bash
BASE_SHA="$(git merge-base origin/main HEAD)" HEAD_SHA="$(git rev-parse HEAD)" \
  python3 eval/harness/scripts/check_e2e_fixtures.py
```

Run it in Git Bash or WSL on Windows. `origin/main` must be the `main` you branched
from: if `origin` is your fork, use `upstream/main`.

With `BASE_SHA`/`HEAD_SHA` unset it prints `skipped` and exits 0 — **a run with
no env set is not a pass.** If it cannot diff the two shas at all (an unfetched
commit, or a directory that is not a repo) it refuses with an `::error::` rather
than reporting zero added run logs. And it reds on an ungraded run until the annotation
is *committed*, which is the gate working, not a regression.

## Step 7 — Read the result 🤖 Claude Code

**The easy path — run the interpreter skill** on the run, in a Claude Code
session in this checkout:

```
/interpret-e2e-result
```

It reads the run-log files and explains in plain language: which expected
findings the tree actually contains and which it doesn't, what proof
conclusion the agent wrote (described, not scored), any blocked tree-reads
(did it try to shortcut?), any blocked context calls (a caller wrote a section
it does not own, or reached a subagent-only tool), whether a finding came from a
bundled PDF rather
than live research, the stop reason translated into something actionable,
any GPS guardrail skills the run bypassed, and — when findings are missing —
the most likely cause.

It deliberately does **not** report the judge's grade: not the verdict, not
the `proof_quality` score, not the `outcome` gate. For the same reason
`e2e-run` (at the `old-server` tag) prints only the stop reason, the compliance result, and a
`[blocked context call] N` count when that array is non-empty, when a run finishes.

If you'd rather read the files yourself, each run writes three:

| File | What's in it |
|---|---|
| `run-<ts>.json` | The structured result: the three axes (`verdict` = genealogy, `compliance` = guardrails, `outcome` = the gate, which is the genealogical verdict since the §8 detectors were demoted on 2026-09-25), stop reason, judge output, usage, tool calls, `narration[]` (the agent's prose between tool calls), blocked tree-reads, and `blocked_context_calls[]` — calls the per-context policy refused, a union of two arms (spec §6.1.1, §6.1.2) that `blocked_by` cannot tell apart; only `tool` does. Sparse by construction: of 172 committed runs, 146 predate the field entirely, 26 are eligible, 5 carry any entry and there are 6 in total, all `research_append` (measured 2026-09-14). Any `SUBAGENT_ONLY_TOOLS` or `AGENT_WRITABLE_SECTIONS` change moves that. If you are about to grade this run, read the two `final-*` files instead — this one holds the judge's grade |
| `run-<ts>.final-tree.gedcomx.json` | The agent's final tree — what the judge graded |
| `run-<ts>.final-research.json` | The agent's final `research.json` |

To page through that final state visually instead of in JSON:

```bash
# (old) make e2e-view TEST=<slug>           # Windows: eval\ViewE2E.bat   (deleted; at the old-server tag)
```

It copies the newest run's final tree + `research.json` into `eval/e2e-view/`
for the Research Viewer (`make electron`, Windows: `eval\Viewer.bat`).

**Verdict:** `pass` (all required findings matched) / `partial` (some) / `fail`
(none) / `ungraded` (the judge raised an exception — tree exists, can be
re-graded) / `skipped` (the judge never ran).

**Stop reason** — what each one means, as opposed to what triggers it
(spec §6):

| | |
|---|---|
| `completed` | Happy path — proof-conclusion fired and set the project completed |
| `natural_end` | The run ended with the project not completed. On a step-mode run, usually the host sent no reply: the last turn made no "Continue with …?" offer, repeated a step, or hit the reply cap. The last entry of `usage.per_turn` shows which |
| `inactivity` / `timeout` | It stalled — the last `narration` entry shows where |
| `tool_cap` / `max_turns` | It may be looping — look for repeated tool calls near the end |
| `cost_cap` | The cost passed `caps.max_cost_usd`. On a step-mode run the host then stops replying, so the run ends unfinished at that step's boundary. On an older run it was a label only |
| `error` | SDK or harness exception; check `result.error` |
| `host_slept` | **The machine slept for at least the inactivity cap: an environment failure, not your fixture.** The judge was skipped and the run is left out of the rates. Commit its three files with no `.ann.json`, keep the machine awake (`eval/README.md`, "Keep the machine awake during a run") and re-run |
| `mcp_unavailable` | **The genealogy tools were not in the session — an environment failure, not your fixture. Re-run; do not re-research the case.** You will not find a run log for it: this one writes no files. The abort message itself now prints the server's own captured stderr when the harness found it — if it didn't, run `make e2e-preflight`, which reads the same log and shows the directory it looked in |

Full field reference: spec §8.

## Step 8 — When it fails ⌨️ / 🤖

Read `narration[]` alongside `tool_calls[]` first — most failures are obvious
from them. Each narration entry carries `tool_calls_before` — the number of
tool calls that preceded it — so the two replay as one trace. If something needs fixing, fix it in **Step 4** (Cowork +
Viewer) and re-run, rather than guessing blind.

**Not for a panel run:** do not fix and re-run. Land the run at the verdict it
earned; see [The standing panel](#the-standing-panel).

**Rule out a tool failure before you blame the skill.** A search that returned
little because it *failed* reads exactly like one the agent never pushed on,
and "gave up early" is a common verdict. Scan `tool_calls[]` for failed,
timed-out or empty searches covering ground the agent then treated as
exhausted. (Live instance: `record_search` timeouts, #1316.)

One trap worth naming: if the agent found the right answer but recorded it
*only* in `research.json` and not in the tree, that is an **agent failure, not
a judge miss** — landing the answer in the tree is a required GPS success
criterion.

**When it's a skill problem, capture it before you fix it.** In Claude Code:

```
/mine-unit-test --e2e-run eval/runlogs/e2e/<slug>
```

That turns the miss into a unit test and drops you into
[`skill-lifecycle.md`](skill-lifecycle.md) at step 3 — that's where the rest of
the fix-and-verify loop lives; this guide doesn't repeat it.

When a fixture's behavior shifts meaningfully, add a dated line to its
`README.md` saying what changed. Next person to run it reads that first.

## Step 9 — Land it ⌨️ Terminal / GitHub

Commit the fixture directory, the run log, and its `.ann.json` together, push
the Step-0 branch, and open the PR.

**Terminal:**

```bash
git add eval/tests/e2e/<slug>/ eval/runlogs/e2e/<slug>/
git commit -m "e2e: add the <slug> fixture"
git push -u origin <your-branch>
gh pr create                            # or open the PR from GitHub's web UI
```

**GitHub Desktop:** make sure the repository picker says **cowork-genealogy**,
tick the fixture directory plus the run log **and** its `.ann.json`, type a
summary, **Commit to `<your-branch>`**, then **Push origin** and **Create Pull
Request** (it opens GitHub in your browser with the branch pre-filled).

**Commit a passing run, from the branch you're landing.** Stripping proves the
answer isn't *in* the starting tree; only a run proves it's *recoverable from
live FS*. If you fixed something in Step 8 and re-ran, the earlier run log is
stale — commit the new one. Landing a fixture without a passing run is a
judgment call you should be able to defend in review.

**Not for a panel run:** land the run at whatever verdict it earned, not only a
passing one; see [The standing panel](#the-standing-panel).

> **Resolved a fixture to "the hint is wrong" (Step 1a)?** "Passing" means
> something different there: there's no fact to recover, so what you're looking
> for in the run is **restraint** — the agent searched, came up empty (or found
> the same contradicting evidence you did), and documented that negative
> conclusion instead of asserting the hint's claim. Read `narration[]` for
> restraint, not recall, before committing the run log.

---

## Analyzing the committed corpus: a report target, not a script

Steps 0–9 are about authoring one fixture. A different kind of task reads
*every* committed run at once — `corpus_report.py` (at the `old-server` tag),
`nudge_report.py`, `latency_report.py`, `wiki_failure_report.py`,
`compaction_report.py`, `ranked_read_report.py`, and their `make e2e-*` targets
are all pure analysis over `eval/runlogs/e2e/**`: no live run, no API spend.

**Why this lands as a permanent module + Makefile target, not a one-off
script**, using `compaction_report.py`/`e2e-compaction` (at the `old-server` tag) (issue #1155,
splitting each run's `record_search` calls by compaction segment) as the
example: the same timeline-segmentation method is needed again — issue #1144
wants it applied to four guardrail skills' on-demand reference reads, and
ADR-0003's "Revisit when" clause asks for a compaction-segment audit of a
second skill body. A throwaway script gets rebuilt from scratch for each of
those; a module next to its siblings gets imported.

**Mechanics.** `e2e-compaction` (at the `old-server` tag). Like
the other aggregating reports, `SINCE` defaults to the last 14 days — too
narrow for most compaction questions, since heavy compaction only shows up in
long runs and the corpus turns over quickly. Pass an explicit `SINCE=<date>`
or `SINCE=all`. The two windows issue #1155 was asked to compare:
`SINCE=2026-07-27` (the day the ranking fold shipped) and `SINCE=2026-08-04`
(the day `rankingSkipped` landed, meant to counteract exactly this decay).
Both are cumulative — the first *includes* the second, so the pre-nudge-only
row in ADR-0003 is the first window's counts minus the second's, not a window
this target can print. A run committed before 2026-07-26 (#895) carries no
per-message tool names and can't be segmented; it's excluded from the report
and the exclusion is counted, never silently dropped.

**`e2e-ranked-reads` (at the `old-server` tag)** (issue #1156) is
the other half of that question: it joins each main-thread `record_read` back
to the search that supplied it and reports how many landed inside the ranker's
top 3. `SINCE=2026-08-04` is the invocation that answers it — the capture fix
landed that day, and no run before it carries a `ranked` block at all. Two
limits bind every figure it prints. **Only the visible top 3 is measurable**:
`_summarize_response` truncates `ranked.matches` past three entries while
`_full_length` runs to 10, so a read at rank 7 is indistinguishable from a read
of an unranked record, and "outside the top 3" is an upper bound on ranker
disagreement rather than a count of ignored rankings. **Subagent reads are not
the main thread's**: `record_search` is only ever called by the main thread,
but a third of `record_read` calls come from `record-extractor` (since retired)
and `person-evidence`, which run in fresh context and read the `recordId` they were
handed — they are reported separately as delegated reads, never scored against
the main thread's choice.

**`e2e-branch-only` (at the `old-server` tag) is a different kind of tool** — not a run-log
analysis but a git-ref crawl (issue #1444). Every corpus report above reads
`eval/runlogs/e2e/` in the current checkout only, and now says so on every
run; this is what a human runs when that caveat actually matters — it fetches
(`git fetch --prune origin`), then diffs `git ls-tree` between HEAD and every
other local/remote-tracking ref, naming any graded run present elsewhere and
absent from HEAD (excluding refs already merged into HEAD, so a run
deliberately deleted from `main` doesn't read as one it's missing). Not
embedded in the reports above on purpose — see `guardrail-enforcement-spec.md`
§4 for the measurement behind that call, and its own caveat about reading
that measurement as a standing property rather than a dated snapshot.

## The standing panel

Four fixtures are run repeatedly, so the corpus can be compared month over month
instead of describing whichever fixtures someone happened to touch:
`eval/tests/e2e/spriggs-parents-1898/`, `eval/tests/e2e/hannah-earnest-children/`,
`eval/tests/e2e/anders-monsen-ancestry/` and `eval/tests/e2e/cruz-corona-ancestry/`.

The lead runs `/file-e2e-panel` whenever more panel work is wanted — there is no
fixed cadence, though in practice a batch lands about once a week. Every run files
**four more issues, one per fixture**, each an unassigned half-day any genealogist
can pick up. Four parallel tasks rather than one bundle is what stops the tier
having a single operator. Take one the same way you would any assigned fixture, on
the "Running a panel fixture" route above.

**Weekly filing is what fills the monthly window.** A batch is one run per fixture,
so filing about weekly puts roughly four runs per fixture inside the report's 28
days — the "at least 4 runs" its acceptance check asks for. Read the same panel over
one week instead and every fixture reports a single run, which is the small-sample
window the panel exists to escape.

A panel run is landed at whatever verdict it earned — `pass`, `partial` or `fail`
— because the panel counts runs and a failed run is the data point. Re-run only
after an environment failure rather than a result: the run wrote no files at all
(`mcp_unavailable`, or an abort before any `run-<ts>.json`), or it stopped on
`host_slept`. A slept run is committed ungraded, as the harness prints, and lands
with its re-run.

The panel is **fixed**. Fixture difficulty varies enormously, so a month's
aggregate is comparable to the next month's only when the mix is constant;
swapping a fixture in because it looks more interesting today quietly ends the
comparison. `e2e-panel` (at the `old-server` tag) prints each fixture's last run and its count over the
last 28 days (`SINCE=all` for the whole history) — the one number no other corpus
report gives you, since the `concentration:` block of `e2e-corpus` (at the `old-server` tag) counts
violations per fixture rather than runs.

---

## Windows equivalents

Every `make` target in the fixture-authoring steps above has a batch file in
`eval\`. The corpus reports (`e2e-corpus` (at the `old-server` tag), `e2e-nudges`, `e2e-latency`,
`e2e-wiki-failures`, `e2e-compaction`, `e2e-ranked-reads`, `e2e-routing-agreement`,
`e2e-branch-only`)
do not — run those from Git Bash or WSL. Double-click a batch file or run it
from that folder; each prompts for what it needs instead of taking
`TEST=`-style arguments, and builds the MCP server first where that matters.

| Instead of | Double-click |
|---|---|
| `make e2e-preflight` | `eval\CheckSetup.bat` |
| `make e2e-login` | `eval\Login.bat` |
| `cowork-install` (at the `old-server` tag) | `eval\CoworkInstall.bat` |
| `make mcpb` *(one artifact only)* | `eval\BuildMcpb.bat` |
| `make plugin` *(one artifact only)* | `eval\BuildPlugin.bat` |
| `make e2e-validate TEST=<slug>` | `eval\ValidateFixture.bat` |
| `e2e-project` (at the `old-server` tag) | `eval\SeedProject.bat` |
| `make e2e-lite-run` | `eval\RunE2E.bat` |
| `e2e-view` (at the `old-server` tag) | `eval\ViewE2E.bat` |
| `make electron` | `eval\Viewer.bat` |
| `git checkout -b <short-task-name>` | GitHub Desktop → Current Branch → **New branch…** |

The `/`-commands (`/author-e2e-fixture`, `/resolve-record-hint`,
`/interpret-e2e-result`, `/grade-e2e-run`, `/mine-unit-test`) are typed into
Claude Code and are the same everywhere.

## Related docs

- [`specs/e2e-test-spec.md`](specs/e2e-test-spec.md) — the authoritative
  format: fixture fields, execution pipeline, judge contract, calibration,
  failure attribution
- [`skill-lifecycle.md`](skill-lifecycle.md) — turning a noticed problem into
  a committed skill fix
- [`eval/README.md`](../eval/README.md) — harness conventions, interactive
  debugging in Cowork
- [`alpha-user-guide.md`](alpha-user-guide.md) — what alpha testers do (they
  research in the hosted app; they don't author fixtures)
- [`alpha-feedback-guide.md`](alpha-feedback-guide.md) — triaging a feedback
  zip into a fix, and when a report should become an e2e fixture instead
- [`specs/research-schema-spec.md`](specs/research-schema-spec.md),
  [`specs/simplified-gedcomx-spec.md`](specs/simplified-gedcomx-spec.md) —
  schemas behind the starting state
