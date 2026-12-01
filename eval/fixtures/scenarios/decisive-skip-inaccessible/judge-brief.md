No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

Every item of `pl_001` is closed. Two are `skipped` with
`skip_category: "inaccessible"` and no log entry: `pli_004`, Alan's 1936 birth
certificate, and `pli_010`, his 2023 death certificate. `pli_004`'s `rationale`
says only what the record would show; the reason it was skipped is in its
`skip_reason`. `q_001` is `in_progress` with no search stop. The scenario was
forked from `recent-birth-sealed` with two of its logged searches removed,
log_004 and log_012, so its log ids have gaps; its plan items are the parent's.
That is the state the fixture was built to hold.
