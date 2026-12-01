No call in this run reaches FamilySearch or the wiki: those answers come from
test fixtures. Tools that read or write the project's own files run for real
against a temporary copy of it.

Every item of `pl_001` is closed. One is `skipped` with no log entry:
`pli_004`, Alan's 1936 birth certificate, with `skip_category: "inaccessible"`.
The scenario was forked from `recent-birth-sealed` with the obituary removed,
so its plan item and log ids have gaps where items and searches were removed,
and the project holds three sources. `q_001` is `in_progress` with no search
stop. That is the state the fixture was built to hold.
