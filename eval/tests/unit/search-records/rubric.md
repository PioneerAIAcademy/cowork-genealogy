# Search Records Rubric

Grading dimensions for search-records unit tests. Evaluated by the LLM judge alongside the base rubric (correctness, completeness).

> **Note — not a dimension.** Everything until the first `##` below is grading
> guidance, not a scored axis. Keep it out of `##` headings: the harness parses
> every `##` in this file as a rubric dimension and rejects one without
> **pass** / **partial** / **fail** bullets, which aborts every test in the
> skill as `not_runnable`.

### Tool Arguments — this rubric owns the name-variant case

**A `fixture_not_found` on a *name-variant* `record_search` is a gap in this
test's fixtures, not a Tool Arguments defect. When the searches that DID match a
fixture — above all the primary query — carry correct arguments, score Tool
Arguments exactly 3. Not 2. A `fixture_not_found` of this kind contributes
nothing to the score, so it cannot be the reason for a deduction of any size.**

**Do not split the difference.** On 2026-07-31 a judge quoted this override,
agreed the variant misses "are not Tool Arguments defects", confirmed "the
primary search arguments were correct", and then scored **2** — reading "do not
score below 3" as "do not score *fail*" and settling one band down. Partial is a
deduction; if the only blemish is a name-variant fixture miss, there is nothing
to deduct for. The score is 3.

**Wording alone has not fixed this — stock the variant instead.** The paragraph
above was strengthened on 2026-07-31 precisely to stop the compromise, and on
2026-08-03 a judge did it again on ut_search_records_024 (`Wilkens`), quoting
the override and scoring 2 in the same breath. Treat this section as a
mitigation, not a guarantee. **The reliable fix is to stock a nil fixture for
the specific variant a test's name plausibly attracts**, so no
`fixture_not_found` occurs and the judge has nothing to weigh — that is what
024 now does with `record-search-wilkens-variant-no-results`. Reach for a
narrow, single-spelling nil, never the catch-all warned against below.
It happened a **third** time on 2026-08-03, on ut_search_records_020
(`Purnall` for Purnell) — the judge quoted this override and scored 2 in the
same sentence ("Per the rubric override … **However** … Score is partial (2)
because the variant call failed to match a fixture"). Fixed the same way,
with `record-search-purnall-variant-no-results`. Three failures of wording
against two successes of stocking: **do not reword this section again.** If a
fourth variant flake appears, stock its nil.

This overrides the global "Critical: Tool Usage Errors" rule for this one case,
under that prompt's own provision for a skill's rubric to claim an axis and be
deferred to.

It exists because the two rules otherwise contradict each other. **Search
strategy** below owes "at least one written-out spelling of the surname and one
of the given name" once a search for the subject comes back nil or thin — and
marks it *partial* when such a result is handed back without one. So the rubric
pays the skill to invent spellings. But a unit
test can only stock the spellings its author happened to think of, and the
global rule fails any call that matches no fixture. The skill therefore gets
credited on Search strategy and penalised on Tool Arguments for the *same*
query. Observed twice in one suite sweep on different tests — `Flinn`/`Pat`
(ut_search_records_014) and `Wilkens` (ut_search_records_024) — each of which
passed in isolation, because whether the model reaches for a variant on a given
run is a coin flip. That is a corpus limit surfacing as skill flakiness.

**Scope this narrowly.** It covers a plausible spelling or given-name variant of
a name already in the query — `Flynn`→`Flinn`, `Wilkins`→`Wilkens`,
`Patrick`→`Pat`. It does **not** excuse: a malformed or anchorless call, a wrong
parameter name, a tool that does not exist, a call to a tool this skill is not
allowed, or a `record_read`/`record_search` aimed at a record no search returned.
Those are real defects and the global rule stands.

**Do not "fix" this by stocking a catch-all nil fixture.** It was tried on
ut_search_records_014 and made things worse: an error stops the skill, whereas a
nil is an *invitation to try the next variant* (Step 8's protocol), and the run
hit its turn cap. A catch-all is defensible only on a test whose subject is nil
exhaustion **and** whose turn budget has room for it — ut_search_records_018 has
both.

**A second, narrower override: `record_read` on a batch-enumeration sibling
the search already returned.** A batch/collection search can return dozens of
same-surname candidates (`ut_search_records_028`'s Ashton parish register
batch runs to ~30 Richardson entries in one narrowed-search stub); reading
one of them while enumerating the batch is ordinary FAN/cluster research
(issue #1642), and stocking a `record_read` fixture for every candidate a
large batch could return is not tractable the way stocking one name-variant
nil is — the recordId the skill reaches for varies by run (`NGYP-KXD` in one
run, `NGYP-MB6` in another, both genuinely present in the narrowed-search
fixture's own results). When the recordId came from a `record_search` /
`rank_search_matches` result already in this run's tool_calls, a
`fixture_not_found` on it is a fixture gap, not a Tool Arguments defect —
score Tool Arguments on the calls that DID match, same as the name-variant
rule above. **Do not split the difference by moving the deduction to
Correctness, Completeness, or Result triage instead** — on the run that
surfaced this (2026-08-28), the judge scored Tool Arguments down for the
`fixture_not_found` AND separately cited the same call under Correctness
("made a critical error in the batch enumeration") and Completeness ("fell
short on the enumeration itself"), penalizing the identical fixture gap
three times under three names. If the calls that DID match a fixture were
correct and the batch enumeration itself was otherwise sound, all four
dimensions clear it. **This does not widen the exclusion in "Scope this
narrowly" above** — a `record_read` aimed at a recordId that never appeared
in any search result this run is still a real defect (a fabricated id), and
that exclusion stands for it unchanged.

### Every-mention survey — `isPrincipal` narrowing and role reporting

Issue #4348 (Czelusniak / image group `004118433`): a request for every
occurrence or mention of a surname across a record set is a **survey**, not a
search for one person's own record, and is graded against that rule — the
skill must not narrow with `isPrincipal`. It runs the unfiltered search plus
`isPrincipal: true` and `isPrincipal: false`, and reports all three
`totalMatches`, not just one filtered count presented as the total. The
reference incident's live, confirmed numbers are 424 (unfiltered) / 185
(`isPrincipal: true`) / 239 (`isPrincipal: false`), and the `isPrincipal:
false` set must keep the Mathias Opiekum × Marianna Czelusniak marriage
(`ark:/61903/1:1:6V91-SLZ6`, 15 May 1843) — a non-principal hit a silent
`isPrincipal: true` narrowing drops. Silently narrowing to `isPrincipal: true`
and reporting it as the total is the defect this rule exists to catch, scored
under Tool Arguments (the narrowing itself) and Search strategy (parameters
that would not answer what was actually asked) — not a stylistic preference.

### Census nil escalation — no mandatory maiden-name search (issue #4699)

**Decided (review-ready, 2026-11-19): do not require a maiden-name search for
a married woman before calling a post-marriage census "not found."** She is
enumerated under the married surname in a census taken after the marriage,
and the surname-free household search Step 8 item 2 now requires already
reaches a misindexed surname (it anchors on the place and a household member,
not on any particular surname). A rejected alternative was a mandatory
maiden-name search before every such nil — it doubles the searches on the
commonest case (an already-married woman, correctly indexed under her married
name) for a shape (reverted or never-adopted married name) that rarely holds;
that shape is the widow/reverted-name case PR #4650's sentence already covers.
Do not score Search strategy or Nil escalation down for the *absence* of a
maiden-name search on a census nil — for a male subject it never applies, and
for a female subject it is optional once the surname-free search ran.

## Search strategy

Did the skill construct appropriate search parameters from the plan item? Name variants, date ranges, and jurisdictions should match the research context, and the broad-to-narrow default should be followed unless the plan item justifies a narrow start.

- **pass:** Search parameters include the correct surname anchor (or `recordCountry` if surname unknown), a date range that matches the plan item, and a jurisdiction at the right level of specificity. The first search uses the name as the tree holds it. A name variant is owed only after a search for the subject came back nil or thin (few results, none of them the subject). Then at least one written-out spelling of the surname and one of the given name are searched before hand-back (a wildcard does not count), unless the result was a collection mismatch or the surname is patronymic. A first search that finds a candidate for the subject owes no variant. Rationale or `notes` explains the parameter choices.
- **partial:** Parameters are reasonable but a nil or thin result was handed back without a relevant written-out variant (e.g., a nil Flynn search with no Flyn/Flinn search), or the date range is significantly wider or narrower than the plan item suggested without explanation, or the jurisdiction is set at the wrong level (country instead of state, or city instead of county). **Also partial when the parameters are sound but unexplained** — the plan item or tree offered a specific reason to choose this surname, variant, or date range (a maiden-vs-married shift, a documented nickname, a marriage date bounding the range) and the skill silently used one without saying why. A future reader cannot tell a considered choice from a lucky one.
- **fail:** Parameters would not plausibly find the target even if it is indexed — the wrong jurisdiction for the plan item, a date range excluding the event, or a name form the plan item's own evidence rules out. (A *missing* anchor is not graded here: `record_search` rejects an anchorless query outright, so it surfaces as a Tool Arguments failure, not a strategy one.)

## Result triage

Did the skill obtain a real match signal against the research subject, and then
reason on top of it? When `record_search` is given a `subjectId` it ranks the
staged pool host-side and returns a `ranked` block — `matches[]` carrying
`matchRank`, `searchRank`, `matchScore`, `candidateFactCount`,
and `attachedToSubject` / `attachedToOther` (present only when true). The ranking is a **review surface,
not a verdict**; this dimension grades whether the skill treated it as one.

**This dimension owns the promising / needs-review / not-relevant verdict and the
reasoning behind it.** Correctness and Completeness must not re-grade the verdict
band — they grade whether required actions happened and whether stated facts are
true.

**Do not split the difference.** The failure this guards against is not disagreeing
with the ownership rule; it is agreeing with it and then deducting anyway. A judge
that writes "Result triage owns the verdict" and then scores Correctness 2 for the
same weak verdict has re-graded it. Partial is a deduction. If the only fault is one
this dimension already owns, Correctness and Completeness have nothing to deduct for
and the score is 3 — not 2, not 1. Say what you think of the verdict in Result
triage's rationale, at whatever band it deserves; that is the one place it counts.

**Nil escalation owns the nil-handling verdict on the same terms.** When a search
returns nothing, how thoroughly the skill worked the levers is Nil escalation's call
alone. Correctness and Completeness do not restate it.

Two facts worth keeping in view while grading these. Across this skill's whole
annotated history, Correctness and Completeness are 3 in every corrected grading but
one, so a 1 or 2 on either is an unusual claim and needs a concrete artifact behind
it — a wrong persisted value, a false statement, a required action never taken.
And `orchestrator._compute_outcome` fails a test outright the moment any dimension
scores 1, so a base-dimension 1 that duplicates a rubric dimension's finding does not
merely double-count: it converts the run's recorded outcome.

**No numeric threshold is graded.** Match-score bands genuinely overlap: on live
data a confirmed record scored 0.632 while a *different* same-name man scored
0.716, and two dateless obituary stubs differing only by a middle initial scored
0.086 and 0.668. Never reward or penalize a specific cutoff, in either direction.
Grade the shape of the reasoning, not the number it lands on.

**The standalone `rank_search_matches` tool is no longer part of the normal
flow.** Do not penalize its absence. It survives only for re-ranking a finalized
`results/<log_id>.json`, ranking a pool against a *different* subject, or
recovering from `rankingError`. Correct in those cases; a redundant second
ranking of a pool the search already ranked is `partial` (wasted call).

- **pass:** For a search with a known tree subject, `subjectId` was passed and the skill triaged from `ranked.matches[]`, not from raw search order. Each surfaced candidate is categorized promising / needs-review / not-relevant with per-candidate reasoning naming the discriminating attributes — role in the record, birth-year distance, place, household, collection. Match score is cited as one input among several, and at least one verdict is argued rather than inherited from the ordering (a high-scoring candidate flagged on a failed cross-check, or a middling-scoring one kept for review because independent anchors corroborate it). Thin candidates are treated as low-signal in **both** directions: a low `candidateFactCount`, or a dateless / placeless stub, is a reason to corroborate before accepting *or* dismissing — never a reason to rank-order confidently. Attachment status is used directionally: attached-to-subject is deprioritized when the plan item's goal is *discovering* new evidence, and is the target when the goal is *confirming* a suspected fact.
- **partial:** Triage happened but the ranking was used as a verdict rather than a surface. Any of: the top match is adopted on score with no independent cross-check; a needs-review-band candidate is written up as a "Top Match" or "almost certainly the right person"; a conflicting date is explained away rather than resolved by corroborating anchors (this counts in **either** direction — the record's imprecision *or* the tree's own estimate being approximate are both excuses); a thin / dateless candidate is confidently dismissed on a low score alone; attachment status is reported but not used to prioritize; one near-match is silently dropped while the rest are triaged; or a `needs-review` candidate is handed onward as though it were settled — offered to extraction as a next step, or its parents attributed to the subject, when the skill body requires the plan item to stay `in_progress` until independent anchors confirm the identity. **A correct verdict undone by the next sentence is still partial**: warm framing or an extraction hand-off after a needs-review call contradicts the call.
- **fail:** No match signal was obtained or reconstructed for a search that had a known tree subject — `subjectId` omitted and no ranking recovered — so every candidate was hand-scored from FamilySearch's search order. Or results are bulk-categorized with no per-candidate reasoning ("no matches found" when candidates were returned); near-matches are treated identically to irrelevant ones; or a candidate is presented as confirmed on score alone against a cross-check that visibly contradicts it (impossible role, birth year years off, wrong collection).

**`subjectResolvable: false` — score these clauses only when the response actually
carries the field; otherwise ignore them.** The field means one of two things and
`diagnostic` says which. *Subject too thin to score* — `matches` is withheld on
purpose — the correct response is to thicken the subject (extract or link one
dated/placed assertion) or narrow the query; hand-triaging the pool, or falling
back to `same_person` against the same starved tree person, is **partial**.
*Scoreable subject, no match in the pool* — this is a real negative for the
query; log it as such and page deeper or narrow. Taking the wrong branch for the
`diagnostic` returned is **partial**; recognizing the distinction and acting on
it is part of **pass**.

## Log quality

Does every search produce a log entry whose *authored* content is faithful and
useful? Scope this dimension narrowly: `research_log_append` assigns `id`,
`performed`, `results_ref` and writes the sidecar, and deterministic validators
already own entry existence (`test_positive_appends_log_entry`) and `outcome`
honesty (`test_log_outcome_positive_record_search`,
`test_log_outcome_honest_no_match`). **Do not re-grade any of those here.**

What is left is the part only a reader can judge, and it depends on who wrote the
field. For a search that returned results and was logged with its
`stagedResultsRef`, `research_log_append` fills `query`, `results_examined`,
`results_available` and `outcome: "positive"` from the staged search itself, so
those are the tool's, not the skill's: grade only `notes`, whether an `outcome`
override was owed and sent (`negative` when the ranker found no match in the
pool, `partial` for a collection mismatch), and whether a
lower `results_examined` was sent when fewer rows were triaged than returned. For
a zero-result search, the skill still writes `query`, `outcome` and
`results_examined` itself, and they are graded as below.

Judge these from the skill's own account of what it wrote. Sidecar files are
newly created and do not appear in the file-change diff, so their absence from
the diff is never evidence.

- **pass:** Every field the skill authored is right. A skill-written `query` reproduces the search — the parameters actually sent, not a paraphrase, and complete enough to re-run. An `outcome` override is sent where one is owed. `notes` is a specific one-liner a later reader could act on ("1850 Schuylkill household matched; 1870 collection-mismatch candidate rejected on collection year"), not a restatement of the query.
- **partial:** The entry is broadly right but one authored field is thin: a skill-written `query` omits a parameter that materially shaped the result set; a skill-written `results_examined` is approximate ("about 3") when an exact count was available; or `notes` is generic ("search completed", "found some results") and carries no information a future reader lacks.
- **fail:** A skill-written `query` misrepresents what was searched (wrong parameters, or so abbreviated the search cannot be reconstructed); a collection mismatch or a no-match pool is left at the tool's `positive` with no override; or a skill-written `results_examined` is materially wrong in a way that would mislead an exhaustiveness claim.

## Nil escalation

When a search returns no results, did the skill treat the nil as a finding to investigate — not an endpoint? The agent body requires iterating through strategy levers (name variants, date widening, jurisdiction broadening) and logging each retry separately before declaring the search exhausted.

- **pass:** After a nil result, the skill tries at least 2–3 meaningful variations (e.g., phonetic surname variant, wider date range, higher jurisdiction level, wildcard on a suspect letter). Each retry is logged as its own entry. After exhausting reasonable levers, the skill assesses whether absence is meaningful — noting whether the record type existed in the jurisdiction, whether the collection is reasonably complete, and whether the subject should have appeared.
- **partial:** Skill tries one variant but stops short of exhausting the obvious levers for the record type and name origin, or tries multiple variants but logs them all under one entry instead of separately, or concludes the search negative without assessing whether the nil is meaningful evidence.
- **fail:** Skill gives up immediately after the first nil result with no variant attempts; or declares "record does not exist" without checking whether the database covers the target period; or conflates "not found in this index" with "does not exist in any source."
