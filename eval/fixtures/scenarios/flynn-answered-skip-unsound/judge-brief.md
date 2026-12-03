The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002` is closed. Two are `skipped` with
`skip_category: "answered"` and a recorded `skip_reason`: `pli_007`, the 1870,
1880 and 1900 censuses, and `pli_009`, Thomas Flynn's naturalization. `q_001`
is `in_progress` with no search stop, and its proof summary `ps_001` is at
`probable`. The scenario keeps `flynn-exhaustive-ready` as it stood before that
scenario was rebuilt. That is the state the fixture was built to hold.
