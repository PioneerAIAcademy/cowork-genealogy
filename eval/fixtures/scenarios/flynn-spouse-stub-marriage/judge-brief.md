The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

The tree holds `I1` Patrick Flynn and his father `I2` Thomas (`RT1`), and no
other person. The project holds five searches, `log_001` to `log_005`, each
with its results in `results/`, and one source from each, `src_001` to
`src_005`, with one assertion each, `a_001` to `a_005`, none yet linked to a
person. The marriage search's plan item, `pli_003`, is `completed`; `pli_001`
and `pli_002` are `in_progress`. That is the state the fixture was built to
hold.
