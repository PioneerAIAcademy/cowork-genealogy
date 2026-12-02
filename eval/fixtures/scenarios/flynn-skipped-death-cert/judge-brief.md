The Flynn family, its records and their ids are invented test fixtures, not
real FamilySearch data. No call in this run reaches FamilySearch or the wiki:
those answers come from test fixtures. Tools that read or write the project's
own files run for real against a temporary copy of it.

Every item of `pl_002` is closed. One is `skipped`: `pli_005`, Patrick's death
certificate, with `skip_category: "no_coverage"`. `pli_011` and `pli_012` are
searched as its fallbacks. The scenario was forked from
`flynn-exhaustive-ready` with the death certificate removed, so the ids skip
log_005, src_004, a_011 to a_013 and pe_005, the tree has no S3, and
`conflicts` is empty. `q_001` is `in_progress` with no search stop, and its
proof summary `ps_001` is at `probable` with `shortfall: "ceiling"`. That is
the state the fixture was built to hold.
