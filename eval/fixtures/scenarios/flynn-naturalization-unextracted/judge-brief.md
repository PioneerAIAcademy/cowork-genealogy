The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002`, `pli_004` to `pli_011`, is closed, and every search is
logged. One item is `skipped`: `pli_011`, the Pottsville city directories, with
`skip_category: "answered"` and a recorded `skip_reason`. Conflict `c_001` is
`resolved`. `q_001` is `in_progress` with no search stop, and its proof summary
`ps_001` is at `probable` with `shortfall: "ceiling"`.

`log_010`, Thomas Flynn's 1856 naturalization (`pli_009`), is `positive` and
nothing was extracted from it: no source, no assertions, `assertion_count` 0.
The scenario was forked from `flynn-exhaustive-ready` with that extraction
removed, so the source, assertion and tree source ids skip a number. That
is the state the fixture was built to hold.
