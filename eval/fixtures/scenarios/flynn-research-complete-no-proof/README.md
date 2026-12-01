# flynn-research-complete-no-proof

Patrick Flynn parentage research — all planned searches completed, exhaustive declaration in place, but no proof_summary has been written yet. Used by `ut_proof_conclusion_002`, which needs the skill to write a new `proved`-tier proof from scratch.

Differs from `flynn-resolved` in these ways:

- **`proof_summaries`:** `[]` — `ps_001` removed so the skill must produce a new entry.
- **Added an Irish Catholic baptism (1845):** `src_005` provides direct + primary evidence of the father-child relationship, recorded by the priest who witnessed Patrick's baptism. The 1860 census does not provide primary information on relationships (the explicit relationship column was not introduced until 1880).
- **Added a contemporaneous family Bible (1845):** `src_006` is a family Bible birth entry recorded by the father, Thomas Flynn — a **second** independent original source with *primary* information on the parent-child relationship, alongside the baptism. This is the key to a defensible `proved`: the skill's own tier table defines `proved` as "2+ independent original sources with primary information," so a single primary source (baptism alone) correctly tier-downs to `probable` (see the senior-review note below). With the baptism **and** the family Bible, the scenario genuinely clears the `proved` bar, corroborated by the indirect census co-residence and the direct-but-secondary death certificate.
- **`q_001` rescoped to the father only:** Original wording asked about "parents" (plural). The fixture's existing evidence (1850/1860 census and 1908 death cert) only names Thomas. When the baptism was added, it also named the mother (Mary Brennan) as Catholic baptismal records always do — and a careful LLM correctly tier-downed the whole question because the mother's identification had only one corroborating source. Rescoping the question to "Who was the father?" matches the actual evidence scope and aligns with the test's intent (verifying `proved`-tier for paternal identification). Maternal identification would be a separate downstream question.

It also differs from `flynn-resolved` in these ways:

- **The objective and `q_001` say Ireland, not Pennsylvania:** `project.objective` reads "born ca. 1845 in Ireland", and `q_001` reads "(b. ~1845, Ireland, d. 1908, Schuylkill County, PA)", consistent with the resolved birthplace conflict `c_001`. `q_001`'s rationale also names the father as the objective and the mother as a separate downstream question.
- **The Bible's provenance:** `log_008` and `src_006` (both added here) state that the Bible descended from Patrick Flynn (d. 1908, Schuylkill County) to his daughter, Mrs James Brown (the wife of the death certificate's informant), and down her line to its present holder.
- **`a_015` is `exact`:** the Bible gives 9 March 1845 and the parish (see "The Bible ties Pennsylvania to the baptism").
- **The plan and `h_001`:** `pl_002` gains item `pli_007` (the family Bible), and `h_001`'s `supporting_assertion_ids` add `a_014` and `a_015`, with its notes rewritten for the five-source, two-primary picture.

These match `flynn-resolved`: `project.status` and every other `project` field except the objective; `q_001.search_stop`'s shape (the same five keys); log entries 1–6, including the negative probate `log_006`; conflict `c_001`; and the other questions, timelines and evaluations. The search_stop text references five sources, two of them with primary information on the relationship.

## Items added vs. flynn-resolved

- `sources[src_005]` — St. Mary's Catholic baptismal register, County Tipperary, Ireland (1845)
- `sources[src_006]` — Flynn family Bible birth entry (imprint 1840), recorded by the father — second primary-information source
- `assertions[a_014]` — parent-child relationship, direct + primary, from src_005 (baptism)
- `assertions[a_015]` — parent-child relationship, direct + primary, from src_006 (family Bible)
- `log[log_007]` — search of NLI Catholic Parish Registers
- `log[log_008]` — examination of the descendant-held family Bible (`pli_007`)
- `person_evidence[pe_007, pe_008]` — links a_014 to I1 (Patrick) and I2 (Thomas)
- `person_evidence[pe_009, pe_010]` — links a_015 to I1 (Patrick) and I2 (Thomas)
- `questions[q_001].resolution_assertion_ids` — appends `a_014`, `a_015`
- `questions[q_001].search_stop` — log_entry_ids appends `log_007`, `log_008`; justification/stop_criteria text updated for the five-source, two-primary picture
- `tree.gedcomx.json.sources[S5, S6]` — NLI catalog entry and the family Bible
- `tree.gedcomx.json.relationships` — **empty** (no pre-loaded `R1`): unlike `flynn-resolved`, the concluded ParentChild link is NOT staged in the pre-state — proof-conclusion must write it (the `tree-write-expected` found-but-lost guard verifies absent → present). `S5`/`S6` are added as top-level tree sources, ready for the skill to cite on the relationship.

## The 1870, 1880 and 1900 censuses are searched

`pl_002` carries `pli_008` (1870 census), `pli_009` (1880) and `pli_010` (1900), all completed, with `log_009`, `log_010` and `log_011`: Patrick heads his own household in each, no parent lives with him, and nothing was extracted for `q_001`. `q_001.search_stop` lists the three log entries.

They are here because the search was not complete without them. On Haiku 5.5, `ut_proof_conclusion_002` came back `probable` in 9 of 9 runs, the agent naming the unsearched 1870 and 1880 censuses. The case was put to a genealogist without the expected answer (2026-11-29): "probable until every searchable or available record is searched (1870 and 1880)". The 1880 census is the first to state relationship to the head of household. The 1890 population schedules are lost, so 1900 is the last census of a man who died in 1908, and it is searched for the same reason.

## The Bible ties Pennsylvania to the baptism

With the censuses searched, `ut_proof_conclusion_002` still came back `probable` about 3 runs in 10 on Haiku 5.5, the agent doubting that the Thomas Flynn of the Tipperary baptism is the Thomas Flynn of the Pennsylvania censuses. That was put to the same genealogist without the expected answer (2026-11-29): probable, and proved "once the Bible's details are checked and the parish search turns up no rival Patrick". He asked whether the Bible was printed before 1845, whose hand the entry is in, and whether it gives the mother's maiden name, a date that fits the baptism and a matching parish.

So the project now records each of those. `src_006`, `log_008`, `a_015` and `pe_009`: the Bible (imprint 1840) is headed "Thomas Flynn his Book 1841" in the hand of the entries, and its entry for Patrick gives 9 March 1845, St. Mary's parish, County Tipperary, and both parents, three days before the 12 March 1845 baptism. `a_015` is therefore `exact`, no longer `approximate`. `log_007`: the baptism register was read for 1844 through 1846 and holds no other Patrick Flynn.

## Used by

- `proof-conclusion` positive test for the `proved` tier — the skill must write a new `proof_summaries` entry with `tier: "proved"`, justifying exhaustiveness from the populated `q_001.search_stop` and reasoning across all five sources, anchored by the two primary-information sources (1845 baptism and family Bible) and including the negative probate result (`log_006`).

## Note on the probate negative result

The negative probate (`log_006`) doesn't contradict the parentage conclusion. It does affect what "reasonably exhaustive" looks like: with no estate proceedings to consult, the conclusion rests on five other independent sources. The `search_stop.stop_criteria` reflects this explicitly.

## Note on the `proved` bar (resolved here)

This scenario originally carried only **one** primary-information source on the relationship (the baptism), which a strict reading of the skill's own `proved = 2+ independent original sources with primary information` rule correctly tier-downs to `probable`. The **family Bible (`src_006`/`a_015`)** is the second independent primary-information source. Its provenance — descended from Patrick Flynn (d. 1908, Schuylkill County) to his daughter, Mrs James Brown, and down her line — is what ties it to the Schuylkill County Patrick, and Mary Brennan, named as his mother in both, links it to the 1845 baptism. With the Bible alone and no stated provenance, the agent held the proof at `probable` in 2 of 3 runs.

**Still open for senior review:** `flynn-resolved` (the base scenario this was forked from) has no primary-information source on the relationship at all (both census co-residence assertions are indeterminate, and the death certificate's is secondary) but is described as `proved`. If other tests depend on `flynn-resolved` being `proved`-eligible, they may need the same second-primary-source treatment.
