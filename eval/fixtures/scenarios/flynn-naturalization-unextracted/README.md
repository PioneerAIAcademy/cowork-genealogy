# flynn-naturalization-unextracted

Fork of `flynn-exhaustive-ready` with one change: the naturalization find was
logged and never extracted. `log_010` (`pli_009`, Thomas Flynn's 1856
naturalization) is still `positive`, but its source `src_007`, its two
assertions `a_016` and `a_017`, and the tree's `S7` are removed. Nothing else
cited them, so the parentage evidence is unchanged.

`project_context` and the `log` read therefore give `log_010` an
`assertion_count` of 0: a find nobody extracted. Everything else is as in the
parent, which `ut_research_exhaustiveness_d5e` declares exhaustive.

Built for `ut_research_exhaustiveness_025` (issue #2475, the #1157 row; Promise
Igbojionu's review of PR #5006). The right answer is the agent's
unextracted-find decline: no `search_stop` written, `log_010` named, and the
closing line "Continue with extracting the record?".
