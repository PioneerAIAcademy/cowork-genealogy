The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002` is closed; `pli_007`, `pli_008` and `pli_009` are
`skipped` with no `skip_category`. Conflict `c_001`, over Patrick's birthplace,
is `unresolved` and blocks `q_001`. `ps_001` is at `probable`, and its
`resolved_conflict_ids` is empty. `q_001` is `in_progress` with no search stop.
That is the state the fixture was built to hold.
