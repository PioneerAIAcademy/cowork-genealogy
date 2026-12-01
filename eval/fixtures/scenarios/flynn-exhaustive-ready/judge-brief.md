The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002`, `pli_004` to `pli_011`, is closed, and every search is
logged. One item is `skipped`: `pli_011`, the Pottsville city directories, with
`skip_category: "answered"` and a recorded `skip_reason`. Conflict `c_001` is
`resolved`. `q_001` is `in_progress` with no search stop, and its proof summary
`ps_001` is at `probable` with `shortfall: "ceiling"`. That is the state the
fixture was built to hold.
