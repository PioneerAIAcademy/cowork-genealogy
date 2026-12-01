The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002` is closed, and three are `skipped` with no log entry:
`pli_007`, the later censuses, with no `skip_category`; `pli_009`, Thomas
Flynn's naturalization, with `skip_category: "user_declined"`, its
`skip_reason` quoting the researcher, and its `rationale` left as the planner
wrote it; and `pli_010`, Thomas Flynn's obituary, with
`skip_category: "inaccessible"`. `q_001` is `in_progress` with no search stop,
and its proof summary `ps_001` is at `probable`. That is the state the fixture
was built to hold.
